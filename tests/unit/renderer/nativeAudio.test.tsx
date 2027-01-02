import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { NativeAudio, NativeAudioState, NativeRequest } from "../../../src/shared/nativeAudio";
import type { LibraryWorkSummary } from "../../../src/shared/types";
import { usePlaybackSession, type PlayableMediaItem, type PlaybackSession } from "../../../src/renderer/hooks/usePlaybackSession";
import { useNativeAudio } from "../../../src/renderer/mobile/useNativeAudio";
import { PlaybackScrubContext } from "../../../src/renderer/hooks/usePlaybackScrub";
import { MobileMini } from "../../../src/renderer/mobile/MobileMini";
import { PlaybackDiagnostics } from "../../../src/renderer/components/PlaybackDiagnostics";
import { gatewayReady } from "../../../src/renderer/tauri/mediaRecovery";
import { audioClock, useAudioBuffer } from "../../../src/renderer/mobile/audioClock";
import { liveSession, queueDifference, queueTracks } from "../../../src/renderer/mobile/nativeQueue";

const item = (path: string, type: "audio" | "video" = "audio"): PlayableMediaItem => ({
  type, path, url: "http://127.0.0.1:45000/kuma/mock/" + path, relativePath: path,
});
const [a, b, c] = [item("01.wav"), item("02.m4a"), item("03.mp4", "video")];
const work: LibraryWorkSummary = {
  id: "local:root-1:folder:.", sourceType: "local", workKind: "folder", language: "zh",
  creator: "录音室", title: "海边", coverPath: null, externalId: null, rjCode: null,
  progress: 0, audioCount: 2, videoCount: 1, imageCount: 0, hasSubtitles: false,
  mediaFiles: [a,b,c], subtitleFiles: [], metadataJson: null,
};
function state(overrides: Partial<NativeAudioState> = {}): NativeAudioState {
  return { revision: 1, sequence: 1, serial: 1, id: 1, index: 0, queueLength: 3,
    phase: "playing", autoplay: true, positionMs: 12000, durationMs: 60000,
    volume: 1, canNext: true, canPrevious: false, ...overrides };
}
function suite(snapshot?: NativeAudioState | Error) {
  const subscribers = new Set<(e: NativeAudioState) => void>();
  const command = vi.fn<NativeAudio["command"]>(async request => {
    if (request.op !== "snapshot") return null;
    if (snapshot instanceof Error) throw snapshot;
    return snapshot ?? null;
  });
  const bridge: NativeAudio = {
    command, onState(fn) { subscribers.add(fn); return () => {subscribers.delete(fn);}; },
  };
  const invoke = vi.fn(async () => [work]);
  vi.stubGlobal("dlsitePlayer", { nativeAudio: bridge, platform: "ios", isMobile: true, isTauri: true, invoke });
  const actions = (op: NativeRequest["op"]) => command.mock.calls.map(([v])=>v).filter(v=>v.op===op);
  const opts = { onStopped: vi.fn(), onPlaybackIntent: vi.fn(), onAudioFallback: vi.fn(), onError: vi.fn(), onProgress: vi.fn(), volume: { current: 1 } };
  let renders=0;
  const hook=renderHook(() => {
    renders++;
    const playback=usePlaybackSession();
    const transport=useNativeAudio(playback,{...opts,onStopped(){playback.stop();opts.onStopped();}});
    return { ...playback, transport };
  }, {wrapper: StrictMode});
  const start=() => {
    act(()=>hook.result.current.start({work,track:a}));
    return (actions("set")[0] as { revision:number }).revision;
  };
  const emit=(event:NativeAudioState) => act(()=>{for(const fn of subscribers)fn(event);});
  return { ...hook, actions, start, emit, opts, command, invoke, subscribers, renders:()=>renders };
}

afterEach(()=>{cleanup();localStorage.clear();vi.unstubAllGlobals();vi.restoreAllMocks();});

it("同一解码行显式重选可请求本地源，按原生确认的来源隐藏缓冲，切歌后不沿用", () => {
  const { start, emit, result, actions } = suite();
  const revision = start();
  emit(state({ revision, bufferedMs: 22000 }));
  const transport = () => result.current.transport;
  expect(transport().offline).toBe(false);
  expect(transport().clock.buffered()).toEqual([12, 22]);
  act(() => transport().playAt(undefined, true));
  expect(actions("play")).toEqual([{ op: "play", revision, preferOffline: true }]);
  expect(actions("select")).toHaveLength(0);
  expect(transport().offline).toBe(false);
  emit(state({ revision, id: 2, sequence: 2, offline: true, bufferedMs: 45000 }));
  expect(transport().offline).toBe(true);
  expect(transport().clock.position()).toBe(12);
  expect(transport().clock.buffered()).toBeNull();
  emit(state({ revision, index: 1, id: 3, sequence: 3, bufferedMs: 30000 }));
  emit(state({ revision, id: 2, sequence: 2, offline: true }));
  expect(transport().offline).toBe(false);
  expect(transport().clock.buffered()).toEqual([12, 30]);
});

it("锁屏暂停和手动切歌撤销待播，自然推进、重复通知和旧会话不抢操作", () => {
  const {start, emit, opts} = suite();
  const revision = start();
  emit(state({revision}));
  emit(state({revision, sequence:2, index:1}));
  expect(opts.onPlaybackIntent).not.toHaveBeenCalled();
  emit(state({revision, sequence:3, index:1, autoplay:false, phase:"paused", remoteControl:true}));
  expect(opts.onPlaybackIntent).toHaveBeenCalledTimes(1);
  emit(state({revision, sequence:4, index:1, autoplay:false, phase:"paused"}));
  emit(state({revision:revision-1, sequence:5, remoteControl:true}));
  expect(opts.onPlaybackIntent).toHaveBeenCalledTimes(1);
  emit(state({revision, sequence:6, remoteControl:true}));
  emit(state({revision, sequence:6, remoteControl:true}));
  expect(opts.onPlaybackIntent).toHaveBeenCalledTimes(2);
});

it.each([true, false])("系统暂停和选曲回执交错，只立即撤销一次待播，暂停先到 %s", async early => {
  const { command, result, start, emit, opts } = suite();
  const revision = start();
  emit(state({ revision }));
  let finish!: (s: NativeAudioState) => void;
  command.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  act(() => result.current.playAt(1));
  const pause = state({ revision, sequence: 4, index: 1, autoplay: false, phase: "paused", remoteControl: true });
  if (early) {
    emit(pause);
    expect(opts.onPlaybackIntent).toHaveBeenCalledOnce();
  }
  await act(async () => finish(state({ revision, sequence: 3, index: 1 })));
  if (!early) emit(pause);
  expect(result.current.session?.track).toBe(b);
  expect(result.current.transport.playing).toBe(false);
  expect(opts.onPlaybackIntent).toHaveBeenCalledOnce();
});

it("旧轨系统操作立即生效，后到的更新选曲回执仍可切歌", async () => {
  const { command, result, start, emit, opts } = suite();
  const revision = start();
  emit(state({ revision }));
  let finish!: (s: NativeAudioState) => void;
  command.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  act(() => result.current.playAt(1));
  emit(state({ revision, sequence: 2, autoplay: false, phase: "paused", remoteControl: true }));
  expect(opts.onPlaybackIntent).toHaveBeenCalledOnce();
  await act(async () => finish(state({ revision, sequence: 3, index: 1 })));
  expect(result.current.session?.track).toBe(b);
  expect(result.current.transport.playing).toBe(true);
  expect(opts.onPlaybackIntent).toHaveBeenCalledOnce();
});

it("连续选曲间去除重复和过期系统指令，同轨新指令和新队列独立生效", async () => {
  const { command, result, start, emit, opts, actions } = suite();
  const revision = start();
  emit(state({ revision }));
  const replies: ((s: NativeAudioState) => void)[] = [];
  command.mockImplementation(() => new Promise(resolve => { replies.push(resolve); }));
  act(() => result.current.playAt(1));
  const pause = state({ revision, sequence: 4, index: 1, autoplay: false, phase: "paused", remoteControl: true });
  emit(pause);
  emit({ ...pause });
  expect(opts.onPlaybackIntent).toHaveBeenCalledOnce();
  act(() => result.current.playAt(0));
  emit({ ...pause });
  emit({ ...pause, sequence: 3 });
  expect(opts.onPlaybackIntent).toHaveBeenCalledOnce();
  emit(state({ revision, sequence: 6, remoteControl: true }));
  emit({ ...pause, sequence: 7, index: 0 });
  expect(opts.onPlaybackIntent).toHaveBeenCalledTimes(3);
  await act(async () => replies[1](state({ revision, sequence: 5 })));
  await act(async () => replies[0](state({ revision, sequence: 2, index: 1 })));
  expect(result.current.session?.track).toBe(a);
  expect(result.current.transport.playing).toBe(false);
  expect(opts.onPlaybackIntent).toHaveBeenCalledTimes(3);
  act(() => result.current.queueActions.cycleRepeat!());
  const edit = actions("edit")[0] as { revision: number };
  emit(state({ revision, sequence: 8, remoteControl: true }));
  expect(opts.onPlaybackIntent).toHaveBeenCalledTimes(3);
  emit(state({ revision: edit.revision, remoteControl: true }));
  expect(opts.onPlaybackIntent).toHaveBeenCalledTimes(4);
});

it("原生音频从整部作品切到当前目录时只更新队列，保留播放位置", () => {
  const { result, actions, emit } = suite();
  const branch = item("YES/next.wav");
  const album = { ...work, mediaFiles: [a, branch, b], audioCount: 3, videoCount: 0 };
  act(() => result.current.start({ work: album, track: a }));
  expect(result.current.session?.queue).toEqual([a, b, branch]);
  const first = actions("set")[0] as { revision: number };
  emit(state({ revision: first.revision }));
  act(() => result.current.start({ work: album, track: a, queue: [a, b], fromFileTree: true }));
  expect(actions("set")).toHaveLength(1);
  expect(actions("edit")).toMatchObject([{ baseRevision: first.revision, splice: { at: 2, remove: 1, insert: [] } }]);
  expect(result.current.transport.clock.position()).toBe(12);
  act(() => result.current.start({ work: album, track: branch, queue: [branch], fromFileTree: true }));
  expect(actions("set").at(-1)).toMatchObject({ index: 0, tracks: [{ relativePath: branch.relativePath }] });
  expect(result.current.canNext).toBe(false);
});

it("系统音频在跨作品切换和停止重开后保持静音", () => {
  const { result, start, emit, actions } = suite();
  const revision = start();
  emit(state({ revision, volume: 0 }));
  act(() => result.current.start({work: {...work, id: "local:root-1:folder:next"},track:b}));
  expect(actions("set").at(-1)).toMatchObject({volume: 0});
  act(() => result.current.stop());
  start();
  expect(actions("set").at(-1)).toMatchObject({volume: 0});
});

it("移动端隐藏时只记住最新进度，恢复可见时同步，取消订阅后不再通知", () => {
  const clock = audioClock(vi.fn());
  const timeline = vi.fn(() => clock.position());
  const unsubscribe = clock.subscribe(timeline);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  clock.update(1);
  clock.update(2);
  expect(timeline).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(timeline).toHaveReturnedWith(2);
  unsubscribe();
  clock.update(3);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(timeline).toHaveBeenCalledOnce();
});

it("暂停时单独更新缓冲，预览不会挪动真实缓冲区间或重绘资料库", () => {
  const { result, start, emit, renders } = suite();
  const paused = state({ revision: start(), phase: "paused", autoplay: false, bufferedMs: 19300 });
  emit(paused);
  const clock = result.current.transport.clock;
  const bar = renderHook(() => useAudioBuffer(clock));
  const first = bar.result.current;
  expect(first).toEqual([12, 19.3]);
  const before = renders();
  act(() => clock.transport.preview(40));
  emit({ ...paused, sequence: 2 });
  expect(bar.result.current).toBe(first);
  emit({ ...paused, sequence: 3, bufferedMs: 65000 });
  expect(bar.result.current).toEqual([12, 60]);
  expect(clock.position()).toBe(40);
  for (const [i, bufferedMs] of [undefined, 12000, 11999, NaN, Infinity].entries()) {
    emit({ ...paused, sequence: 4 + i, bufferedMs });
    expect(bar.result.current).toBeNull();
  }
  expect(renders()).toBe(before);
});

it("定位立刻清除旧缓冲，较早的定位回执不能覆盖更新的缓冲", async () => {
  const { start, result, emit, command } = suite();
  const initial = state({ revision: start(), bufferedMs: 24000 });
  emit(initial);
  const { clock, seek } = result.current.transport;
  let finish!: (s: NativeAudioState) => void;
  command.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  act(() => seek(30));
  expect(clock.buffered()).toBeNull();
  emit({ ...initial, sequence: 3, positionMs: 31000, bufferedMs: 38000 });
  await act(async () => finish({ ...initial, sequence: 2, positionMs: 30000 }));
  expect(clock.buffered()).toEqual([31, 38]);
  emit({ ...initial, sequence: 2 });
  expect(clock.buffered()).toEqual([31, 38]);
});

it.each(["web", "error", "stopped"] as const)("切歌和 %s 状态不沿用旧缓冲", async phase => {
  const { result, start, emit, command } = suite();
  const initial = state({ revision: start(), bufferedMs: 24000 });
  const { clock } = result.current.transport;
  emit(initial);
  expect(clock.buffered()).toEqual([12, 24]);
  const next = { ...initial, sequence: 2, index: 1, id: 2, positionMs: 2000, bufferedMs: 9000 };
  command.mockResolvedValueOnce(next);
  await act(async () => {
    result.current.transport.playAt(1);
    expect(clock.buffered()).toBeNull();
  });
  expect(clock.buffered()).toEqual([2, 9]);
  emit({ ...next, sequence: 3, phase });
  expect(clock.buffered()).toBeNull();
});

it("原生播放只加载一次，时钟样本不重绘整个资料库，返回事件不会触发第二个解码器", () => {
  const { result, actions, start, emit, renders, opts }=suite();
  const revision=start();
  expect(actions("set")).toHaveLength(1);
  const queued=actions("set")[0];
  expect(queued).toMatchObject({index:0,autoplay:true,tracks:[{relativePath:a.relativePath},{relativePath:b.relativePath},{type:"video"}]});
  emit(state({revision}));
  const count=renders();
  for(let i=2;i<=101;i++)emit(state({revision,sequence:i,positionMs:i*250,bufferedMs:42000}));
  expect(renders()).toBe(count);
  expect(result.current.transport.clock.position()).toBe(25.25);
  emit(state({revision,sequence:102,id:2,index:1,positionMs:1000,progress:.25,progressWorkId:work.id}));
  expect(result.current.session?.track).toBe(b);
  expect(opts.onProgress).toHaveBeenLastCalledWith(work.id,.25);
  expect(actions("set")).toHaveLength(1);
  expect(actions("select")).toHaveLength(0);
  emit(state({revision,sequence:97}));
  expect(result.current.session?.track).toBe(b);
  expect(result.current.transport.clock.position()).toBe(1);
});

it("切换循环或拖动排序保留音轨和时钟，旧队列结束与停止事件失效", () => {
  const {result,start,actions,emit,opts}=suite();
  const revision=start();
  emit(state({revision}));
  act(()=>result.current.queueActions.move(0,1));
  act(()=>result.current.queueActions.cycleRepeat!());
  expect(actions("edit")).toHaveLength(2);
  expect(actions("edit")[0]).toMatchObject({baseRevision: revision, move:[0,1]});
  expect(actions("edit")[1]).toMatchObject({repeatMode:"all"});
  expect(actions("edit")[1]).not.toHaveProperty("move");
  expect(actions("update")).toHaveLength(0);
  expect(JSON.stringify(actions("edit"))).not.toContain("url");
  expect(result.current.transport.clock.position()).toBe(12);
  expect(result.current.session?.track).toBe(a);
  emit(state({revision,phase:"stopped",sequence:2}));
  expect(opts.onStopped).not.toHaveBeenCalled();
  act(()=>result.current.stop());
  expect(actions("stop")).toHaveLength(1);
  expect(result.current.transport.active).toBe(false);
});

it("锁屏暂停、拖动预览、连续切歌和主动停止均使用同一条原生命令通道", async () => {
  const {result,start,emit,actions,opts}=suite();
  const revision=start();
  emit(state({revision,phase:"paused",autoplay:false}));
  expect(result.current.transport.playing).toBe(false);
  const clock=result.current.transport.clock;
  clock.transport.preview(32);
  emit(state({revision,positionMs:15400,sequence:2}));
  expect(clock.position()).toBe(32);
  expect(actions("seek")).toHaveLength(0);
  await act(async()=>clock.transport.seek(34));
  expect(actions("seek")).toEqual([{op:"seek",revision,positionMs:34000}]);
  act(()=>{result.current.transport.toggle(); result.current.transport.toggle();});
  expect(actions("toggle")).toHaveLength(2);
  act(()=>result.current.transport.issue({op:"next"}));
  expect(actions("next")).toEqual([{op:"next",revision}]);
  emit(state({revision,phase:"stopped",sequence:3}));
  expect(opts.onStopped).toHaveBeenCalledOnce();
  expect(result.current.session).toBeNull();
  expect(actions("stop")).toHaveLength(0);
});

it.each(["断网", "锁屏"])("定位回执到达前先收到%s状态，应以系统最后确认的位置为准", async mode => {
  const { start, result, emit, command } = suite();
  const revision = start();
  const initial = mode === "断网" ? state({ revision, phase: "error", code: "network" })
    : state({ revision, autoplay: false, phase: "paused" });
  emit(initial);
  let finish!: (s: NativeAudioState) => void;
  command.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  act(() => result.current.transport.seek(34));
  const reply = { ...initial, sequence: 2, positionMs: mode === "断网" ? 12000 : 34000 };
  // Native transport publishes to listeners before the command promise settles.
  emit(reply);
  if (mode === "锁屏") emit({ ...initial, sequence: 3, remoteControl: true, positionMs: 48000 });
  await act(async () => finish(reply));
  expect(result.current.transport.clock.position()).toBe(mode === "断网" ? 12 : 48);
});

it.each(["锁屏定位", "解码器重试", "网络错误"])("定位请求失败时已有同轨的%s，使用更新的位置和状态", async mode => {
  const { start, result, emit, command, opts } = suite();
  const revision = start();
  emit(state({ revision }));
  let reject!: (error: Error) => void;
  command.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  act(() => result.current.transport.seek(18));
  expect(result.current.transport.clock.position()).toBe(18);
  emit(state({ revision, sequence: 3, id: mode === "解码器重试" ? 2 : 1, positionMs: 37000,
    remoteControl: mode === "锁屏定位", autoplay: false, phase: mode === "网络错误" ? "error" : "paused",
    code: mode === "网络错误" ? "network" : undefined }));
  const notifications = opts.onError.mock.calls.length;
  await act(async () => reject(new Error("stale")));
  expect(result.current.transport.clock.position()).toBe(37);
  expect(result.current.transport.failed).toBe(mode === "网络错误");
  expect(result.current.transport.networkError).toBe(mode === "网络错误");
  expect(opts.onError).toHaveBeenCalledTimes(notifications);
});

it("定位请求失败且没有新的状态时仍然报告错误", async () => {
  const { start, result, emit, command, opts } = suite();
  const revision = start();
  emit(state({ revision }));
  command.mockRejectedValueOnce(new Error("failed"));
  await act(async () => result.current.transport.seek(18));
  expect(result.current.transport.failed).toBe(true);
  expect(opts.onError).toHaveBeenLastCalledWith(expect.any(String));
});

it("选曲尚未确认时旧定位失败，不覆盖新曲的拖动位置或报错", async () => {
  const { start, result, emit, command, actions } = suite();
  const revision = start();
  emit(state({ revision }));
  let reject!: (error: Error) => void, confirm!: (s: NativeAudioState) => void;
  command.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }))
    .mockReturnValueOnce(new Promise(resolve => { confirm = resolve; }));
  act(() => result.current.transport.seek(18));
  emit(state({ revision, sequence: 2, positionMs: 15000 }));
  act(() => result.current.transport.playAt(1));
  act(() => result.current.transport.seek(40));
  await act(async () => reject(new Error("stale")));
  expect(result.current.transport.failed).toBe(false);
  expect(result.current.transport.clock.position()).toBe(40);
  await act(async () => confirm(state({ revision, sequence: 3, index: 1, id: 2 })));
  expect(result.current.session?.track).toBe(b);
  expect(actions("seek").at(-1)).toMatchObject({ revision, positionMs: 40000 });
});

it.each([true, false])("切歌后旧定位不影响新曲的定位和播放状态，旧命令失败 %s", async rejected => {
  const { start, result, emit, command } = suite();
  const revision = start();
  emit(state({ revision }));
  let finish!: () => void, confirm!: (s: NativeAudioState) => void;
  command.mockReturnValueOnce(new Promise((resolve, reject) => {
    finish = () => rejected ? reject(new Error("stale")) : resolve(state({ revision, sequence: 2 }));
  })).mockReturnValueOnce(new Promise(resolve => { confirm = resolve; }));
  act(() => result.current.transport.seek(18));
  const next = state({ revision, sequence: 3, index: 1, id: 2, positionMs: 3000 });
  emit(next);
  act(() => result.current.transport.seek(40));
  await act(async () => finish());
  expect(result.current.transport.failed).toBe(false);
  emit({ ...next, sequence: 4, positionMs: 4000 });
  expect(result.current.transport.clock.position()).toBe(40);
  await act(async () => confirm({ ...next, sequence: 5, positionMs: 39700 }));
  expect(result.current.transport.clock.position()).toBe(39.7);
});

it("切曲时连续后退和快进按新曲的恢复位置逐次截断，只提交最后一个位置", async () => {
  const { result, start, emit, actions, command } = suite();
  const revision = start();
  emit(state({ revision, durationMs: 600000, positionMs: 240000 }));
  command.mockResolvedValueOnce(state({ revision, sequence: 2, index: 1, positionMs: 3000, durationMs: 30000 }));
  const { transport } = result.current;
  await act(async () => {
    transport.issue({ op: "next" });
    transport.seekBy(-10);
    transport.seekBy(15);
    transport.seekBy(15);
    transport.seekBy(15);
    transport.seekBy(-5);
    expect(actions("seek")).toHaveLength(0);
  });
  expect(actions("seek")).toEqual([{ op: "seek", revision, positionMs: 25000 }]);
  expect(transport.clock.position()).toBe(25);
  act(() => result.current.transport.playAt(1));
  expect(actions("play")).toHaveLength(1);
  expect(actions("select")).toHaveLength(0);
});

it("改选后旧回执不再跳转，最新音轨上的手动拖动覆盖更早的快进", async () => {
  const { result, start, emit, actions, command, opts } = suite();
  const revision = start();
  emit(state({ revision }));
  let finish!: (s: NativeAudioState) => void;
  command.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(state({ revision, sequence: 3, positionMs: 3000 }));
  const { transport } = result.current;
  await act(async () => {
    transport.playAt(1);
    transport.seekBy(15);
    transport.issue({ op: "previous" });
    transport.seekBy(15);
    transport.clock.transport.seek(25);
    transport.seekBy(-5);
  });
  await act(async () => finish(state({ revision, sequence: 2, index: 1 })));
  expect(actions("seek")).toEqual([{ op: "seek", revision, positionMs: 20000 }]);
  expect(opts.onPlaybackIntent).toHaveBeenCalledOnce();
  expect(result.current.session?.track).toBe(a);
});

it("切歌途中锁屏选曲生效，旧切歌请求的拒绝不能再覆盖播放状态", async () => {
  const { result, start, emit, actions, command } = suite();
  const revision = start();
  emit(state({ revision }));
  command.mockRejectedValueOnce(new Error("rejected"));
  act(() => {
    result.current.transport.issue({ op: "next" });
    result.current.transport.seekBy(15);
  });
  emit(state({ revision, sequence: 2, id: 2, index: 1, remoteControl: true }));
  emit(state({ revision, sequence: 3, id: 2, index: 1, positionMs: 4000 }));
  await act(async () => {});
  expect(actions("seek")).toHaveLength(0);
  expect(result.current.session?.track).toBe(b);
  expect(result.current.transport.clock.position()).toBe(4);
  expect(result.current.transport.playing).toBe(true);
});

it.each(["系统暂停", "自动换轨", "停止", "拒绝", "空回执", "播放失败", "过期回执"])(
  "切歌时遇到%s，后到的回执不能把之前的快进带到当前音轨", async mode => {
    const { result, start, emit, actions, command } = suite();
    const revision = start();
    emit(state({ revision, sequence: 2 }));
    const target = state({ revision, sequence: 3, index: 1, id: 2 });
    if (mode === "拒绝") command.mockRejectedValueOnce(new Error("rejected"));
    else if (mode === "空回执") command.mockResolvedValueOnce(null);
    else command.mockResolvedValueOnce(mode === "播放失败" ? { ...target, phase: "error" } :
      mode === "过期回执" ? { ...target, sequence: 1 } : target);
    act(() => {
      result.current.transport.issue({ op: "next" });
      result.current.transport.seekBy(15);
      if (mode === "系统暂停") {
        emit({ ...target, sequence: 4, remoteControl: true, autoplay: false, phase: "paused" });
        emit({ ...target, sequence: 5, autoplay: false, phase: "paused" });
      }
      if (mode === "自动换轨") emit(state({ revision, sequence: 4, id: 3 }));
    });
    if (mode === "停止") act(() => result.current.stop());
    await act(async () => {});
    expect(actions("seek")).toHaveLength(0);
    if (mode === "系统暂停") expect(result.current.transport.playing).toBe(false);
    if (mode !== "停止") {
      emit(state({ revision, sequence: 6 }));
      act(() => result.current.transport.seekBy(5));
      expect(actions("seek")).toEqual([{ op: "seek", revision, positionMs: 17000 }]);
    }
  });

it("授权拒绝与断网不直连，只有明确的解码交接可以走网页路径", () => {
  const {result,start,emit,actions,opts}=suite();
  const revision=start();
  emit(state({revision,phase:"error",code:"permission",autoplay:false}));
  expect(result.current.transport.active).toBe(true);
  expect(opts.onError).toHaveBeenLastCalledWith(expect.stringContaining("账号"));
  emit(state({revision,phase:"error",code:"network",sequence:2}));
  fireEvent(window,new CustomEvent(gatewayReady,{detail:{reason:"online"}}));
  expect(actions("recover")).toEqual([{op:"recover",revision}]);
  emit(state({revision,phase:"web",code:"unsupported",sequence:3,positionMs:8000,autoplay:false}));
  expect(result.current.transport.active).toBe(false);
  expect(result.current.transport.fallback).toMatchObject({positionMs:8000,autoplay:false});
  expect(opts.onAudioFallback).toHaveBeenCalledOnce();
  expect(actions("stop")).toHaveLength(1);
  act(()=>result.current.playAt(1));
  expect(result.current.transport.active).toBe(true);
  expect(actions("set")).toHaveLength(2);
});

it("后台跨到视频后释放原生时钟，切回音频重建正确队列", ()=>{
  const {result,start,emit,actions,opts}=suite();
  const revision=start();
  emit(state({revision,index:2,phase:"web",positionMs:19600}));
  expect(opts.onAudioFallback).not.toHaveBeenCalled();
  expect(result.current.session?.track).toBe(c);
  expect(result.current.transport.active).toBe(false);
  expect(result.current.transport.fallback?.positionMs).toBe(19600);
  act(()=>result.current.playAt(0));
  expect(result.current.transport.active).toBe(true);
  expect(actions("set")).toHaveLength(2);
});

it("跨到未获授权的视频时继续由系统处理，重试收到交接后才允许网页播放", () => {
  const { result, start, actions, emit, opts } = suite();
  const revision = start();
  emit(state({ revision, index: 2, phase: "error", code: "permission", autoplay: false }));
  expect(result.current.session?.track).toBe(c);
  expect(result.current.transport.active).toBe(true);
  expect(result.current.transport.fallback).toBeNull();
  expect(opts.onError).toHaveBeenCalledWith(expect.stringContaining("账号"));
  expect(actions("stop")).toHaveLength(0);
  opts.onError.mockClear();
  emit(state({ revision, index: 2, sequence: 2, phase: "error", code: "permission", autoplay: false }));
  expect(opts.onError).not.toHaveBeenCalled();
  act(() => result.current.transport.toggle());
  expect(actions("toggle")).toEqual([{ op: "toggle", revision }]);
  emit(state({ revision, index: 2, sequence: 3, phase: "error", code: "permission", autoplay: false }));
  expect(opts.onError).toHaveBeenCalledWith(expect.stringContaining("账号"));
  expect(result.current.transport.fallback).toBeNull();
  act(() => result.current.transport.toggle());
  emit(state({ revision, index: 2, sequence: 4, phase: "web", positionMs: 6500 }));
  expect(result.current.transport.active).toBe(false);
  expect(result.current.transport.fallback?.positionMs).toBe(6500);
  expect(actions("stop")).toHaveLength(1);
});

it("混排的音声漫画视频仍由独立的网页授权链处理", () => {
  const { result, start, emit, actions } = suite();
  start();
  const video = item("comic.mp4", "video");
  const comic = { ...work, id: "voice-comic:demo", mediaFiles: [video] };
  act(() => result.current.enqueue(comic, video, "next"));
  const edit = actions("edit")[0];
  if (edit.op !== "edit") throw Error("missing edit");
  emit(state({ revision: edit.revision, index: 1, phase: "error", code: "permission", autoplay: false }));
  expect(result.current.session?.work).toBe(comic);
  expect(result.current.transport.active).toBe(false);
  expect(actions("stop")).toHaveLength(1);
});

it("回退只跟随当前目录条目，换签和重排后切到重名同编号的下一首仍使用原生播放", () => {
  const files = (version: number) => [0,1].map(i => {
    const path = `https://example/${i}?v=${version}`;
    return { ...a, id: "same", path, url: path };
  });
  const source = { ...work, sourceType: "kikoeru" as const, mediaFiles: files(1) };
  const { result, actions, emit } = suite();
  act(() => result.current.start({ work: source, track: source.mediaFiles[1] }));
  const first = actions("set")[0];
  if (first.op !== "set") throw Error("missing native load");
  emit(state({ revision: first.revision, index: 1, phase: "web", code: "decode", positionMs: 8000 }));
  act(() => result.current.queueActions.move(1, 0));
  const fresh = files(2);
  act(() => result.current.reconcileWorks([{ ...source, mediaFiles: fresh }]));
  expect(result.current.transport.fallback?.positionMs).toBe(8000);
  act(() => result.current.next());
  expect(result.current.session?.track).toBe(fresh[0]);
  expect(result.current.transport.fallback).toBeNull();
  expect(actions("set")[1]).toMatchObject({ index: 1, tracks: [{ url: fresh[1].url }, { url: fresh[0].url }] });
});

it("重载时系统快照暂时不可用，回到前台能恢复后台队列，不重新加载音轨", async () => {
  const { result, command, actions } = suite(new Error("busy"));
  await act(async () => {});
  const saved = state({ revision: 39, index: 1, catalog: [[work.id, a.relativePath], [work.id, b.relativePath]] });
  command.mockResolvedValue(saved);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  expect(result.current.session).toBeNull();
  hidden.mockReturnValue(false);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(result.current.session?.track).toBe(b);
  expect(result.current.transport.clock.position()).toBe(12);
  expect(actions("set")).toHaveLength(0);
  expect(actions("stop")).toHaveLength(0);
});

it("重载快照不因同一解码器的暂停拖动丢失当前项，不向新解码器传递开播标记", async () => {
  const saved = state({ revision: 39, sequence: 11, queueLength: 2, phase: "paused", autoplay: false,
    pausedAfterStart: true, catalog: [[work.id, a.relativePath], [work.id, b.relativePath]] });
  const { result, command, emit } = suite(saved);
  let finish!: (s: NativeAudioState) => void;
  command.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await act(async () => {});
  const seek = { ...saved, catalog: undefined, pausedAfterStart: undefined, sequence: 14, positionMs: 3100 };
  emit(seek);
  await act(async () => finish({ ...saved, catalog: undefined, sequence: 13 }));
  expect(result.current.transport.clock.position()).toBe(3.1);
  expect(result.current.transport.pausedAfterStart).toBe(true);
  expect(result.current.transport.started).toBe(false);
  emit({ ...seek, sequence: 15, id: 2 });
  expect(result.current.transport.pausedAfterStart).toBe(false);
});

it.each(["停止", "切歌", "过期通知", "其他队列"])("恢复快照晚于%s事件送达时，只接受本队列的最新状态", async mode => {
  const saved = state({ revision: 39, sequence: 11, queueLength: 2, phase: "paused", autoplay: false,
    catalog: [[work.id, a.relativePath], [work.id, b.relativePath]] });
  const { result, actions, command, emit } = suite(saved);
  let finish!: (s: NativeAudioState) => void;
  command.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await act(async () => {});
  expect(actions("snapshot").at(-1)).toEqual({ op: "snapshot" });
  const reply = { ...saved, catalog: undefined, sequence: 13 };
  emit({ ...reply, revision: mode === "其他队列" ? 38 : saved.revision,
    sequence: mode === "过期通知" ? 12 : 14, remoteControl: true,
    ...(mode === "停止" ? { phase: "stopped", queueLength: 0 } : { index: 1, id: 2, positionMs: 3100 }) });
  await act(async () => finish(reply));
  if (mode === "停止") expect(result.current.session).toBeNull();
  else {
    expect(result.current.session?.track).toBe(mode === "切歌" ? b : a);
    expect(result.current.transport.clock.position()).toBe(mode === "切歌" ? 3.1 : 12);
  }
  expect(actions("set")).toHaveLength(0);
  expect(actions("stop")).toHaveLength(0);
});

it("回滚被拒的编辑时，旧版本的停止通知先于快照送达，不能把已停止的队列挂回界面", async () => {
  const { start, result, command, emit, actions, opts } = suite();
  const revision = start();
  emit(state({ revision }));
  let finish!: (s: NativeAudioState) => void;
  const reply = new Promise<NativeAudioState>(resolve => { finish = resolve; });
  command.mockImplementation(async request => request.op === "snapshot" ? reply : null);
  await act(async () => result.current.queueActions.remove!(1));
  expect(actions("snapshot").at(-1)).toEqual({ op: "snapshot" });
  emit(state({ revision, sequence: 4, phase: "stopped", autoplay: false, queueLength: 0, remoteControl: true }));
  await act(async () => finish(state({ revision, sequence: 3, index: 1, id: 2 })));
  expect(result.current.session).toBeNull();
  expect(opts.onStopped).toHaveBeenCalledOnce();
  expect(actions("stop")).toHaveLength(0);
});

it("重连清理缺失音轨时，先到的新版本停止通知优先于清理回执", async () => {
  const saved = state({ revision: 64, sequence: 5, queueLength: 2,
    catalog: [[work.id, a.relativePath], [work.id, "gone.wav"]] });
  const { command, result, actions, emit } = suite(saved);
  let finish!: (s: NativeAudioState) => void;
  const reply = new Promise<NativeAudioState>(resolve => { finish = resolve; });
  command.mockImplementation(async request => request.op === "edit" ? reply : saved);
  await act(async () => {});
  const edit = actions("edit")[0];
  if (edit?.op !== "edit") throw new Error("未清理失效音轨");
  emit(state({ revision: edit.revision, sequence: 8, phase: "stopped", autoplay: false, queueLength: 0 }));
  await act(async () => finish(state({ revision: edit.revision, sequence: 7, queueLength: 1 })));
  expect(result.current.session).toBeNull();
  expect(actions("stop")).toHaveLength(0);
  expect(actions("set")).toHaveLength(0);
});

it("重连读取目录期间后台切走一次性曲目，清理已播项且不重启播放器", async () => {
  const saved = state({ revision: 64, sequence: 5, oneOffIndex: 0,
    catalog: [[work.id, a.relativePath], [work.id, b.relativePath], [work.id, c.relativePath]] });
  const { command, result, actions } = suite(saved);
  const selected = state({ revision: saved.revision, sequence: 7, index: 1, id: 2 });
  command.mockImplementation(async request => request.op === "edit"
    ? { ...selected, revision: request.revision, sequence: 8, index: 0, queueLength: 2 } : selected);
  await act(async () => {});
  expect(result.current.session).toMatchObject({track:b,queue:[b,c],queueIndex:0});
  expect(result.current.session?.retireOnSkip).toBeUndefined();
  expect(actions("edit")).toHaveLength(1);
  expect(actions("set")).toHaveLength(0);
  expect(actions("stop")).toHaveLength(0);
});

it("重连的缺失项复核快照晚于有效切歌通知时，保留新曲目", async () => {
  const saved = state({ revision: 64, sequence: 5, queueLength: 2,
    catalog: [[work.id, "gone.wav"], [work.id, b.relativePath]] });
  const { command, result, actions, emit } = suite(saved);
  let finish!: (s: NativeAudioState) => void;
  command.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await act(async () => {});
  const selected = state({ revision: saved.revision, sequence: 7, index: 1, queueLength: 2, id: 2 });
  command.mockImplementation(async request => request.op === "edit"
    ? { ...selected, revision: request.revision, sequence: 9, index: 0, queueLength: 1 } : { ...selected, sequence: 8 });
  emit(selected);
  await act(async () => finish({ ...saved, catalog: undefined, sequence: 6 }));
  expect(result.current.session?.track).toBe(b);
  expect(actions("edit")).toMatchObject([{ baseRevision: saved.revision, retain: [1] }]);
  expect(actions("stop")).toHaveLength(0);
});

it("恢复快照失败后已经开播并停止，回前台不再恢复旧队列", async () => {
  const { start, result, command, actions } = suite(new Error("busy"));
  await act(async () => {});
  const snapshots = actions("snapshot").length;
  start();
  act(() => result.current.stop());
  command.mockResolvedValue(state({ catalog: [[work.id, b.relativePath]] }));
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(actions("snapshot")).toHaveLength(snapshots);
  expect(result.current.session).toBeNull();
});

it.each(["snapshot", "recover"])("回前台时迟到的 %s 失败不能把已切换的新曲标为播放失败", async op => {
  const { start, result, emit, command, opts } = suite();
  const revision = start();
  emit(state({ revision }));
  let fail!: (reason: Error) => void;
  command.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  if (op === "snapshot") fireEvent(document, new Event("visibilitychange"));
  else fireEvent(window, new CustomEvent(gatewayReady, { detail: { reason: "resume" } }));
  expect(command).toHaveBeenLastCalledWith(expect.objectContaining({ op }));
  emit(state({ revision, sequence: 2, index: 1, id: 2, positionMs: 2100 }));
  await act(async () => fail(new Error("stale")));
  expect(result.current.session?.track).toBe(b);
  expect(result.current.transport.playing).toBe(true);
  expect(result.current.transport.failed).toBe(false);
  expect(opts.onError).toHaveBeenLastCalledWith(null);
});

it("播放界面重载后从 Rust 会话恢复，既不重播也不改变曲序", async()=>{
  const saved=state({phase:"paused",index:1,autoplay:false,positionMs:21250,repeatMode:"one",catalog:[[work.id,a.relativePath],[work.id,b.relativePath]]});
  const {result,actions,subscribers,unmount}=suite(saved);
  await waitFor(()=>expect(result.current.session?.track).toBe(b));
  expect(result.current.transport.clock.position()).toBe(21.25);
  expect(result.current.session?.repeatMode).toBe("one");
  expect(actions("set")).toHaveLength(0);
  expect(actions("play")).toHaveLength(0);
  unmount();
  expect(subscribers.size).toBe(0);
  expect(actions("stop")).toHaveLength(0);
});

it("跨作品重连按各自的作品授权匹配同名文件，已移除来源不再使用",async()=>{
  const other={...work,id:"local:other",mediaFiles:[{...a,path:"other/01.wav",url:"other"}]};
  vi.stubGlobal("dlsitePlayer",{invoke:vi.fn(async()=>[work,other])});
  const queue=await liveSession(state({index:1,catalog:[[work.id,"01.wav"],[other.id,"01.wav"]]}));
  expect(queue!.work.id).toBe(other.id);
  expect(queueTracks(queue!).map(t=>t.workId)).toEqual([work.id,other.id]);
  expect(await liveSession(state({catalog:[["missing","01.wav"]]}))).toBeNull();
});

it("同一作品重名音轨按类型和媒体编号重连，不能拿最后一条覆盖前面各项", async () => {
  const first = {...a,id:"first"};
  const second = {...a,id:"second",path:"alternate",url:"alternate"};
  const video = {...first,type:"video" as const,path:"video",url:"video"};
  const source = {...work,mediaFiles:[first,video,second]};
  vi.stubGlobal("dlsitePlayer",{invoke:vi.fn(async()=>[source])});
  const restored = await liveSession(state({index:1,catalog:[
    [work.id,a.relativePath,"audio","second"],
    [work.id,a.relativePath,"audio","first"],
    [work.id,a.relativePath,"video","first"],
  ]}));
  expect(restored?.track).toBe(first);
  expect(restored?.queue).toEqual([second,first,video]);
  expect(queueTracks(restored!).map(t => t.mediaId)).toEqual(["second","first","first"]);
  expect(await liveSession(state({catalog:[[work.id,a.relativePath]]}))).toBeNull();
  expect(await liveSession(state({catalog:[[work.id,a.relativePath,"audio","missing"]]}))).toBeNull();
});

it("同名音轨换链后仍能分辨当前项与排序，更新不重启播放", () => {
  const first = {...a,id:"first"};
  const second = {...a,id:"second",path:"alternate",url:"alternate"};
  const source: LibraryWorkSummary = {...work,sourceType:"kikoeru",mediaFiles:[first,second]};
  const { result, actions } = suite();
  act(() => result.current.start({work:source,track:first}));
  act(() => result.current.queueActions.move(0,1));
  const fresh = [first,second].map(item=>({...item,path:"new/"+item.id,url:"new/"+item.id}));
  act(() => result.current.reconcileWorks([{...source,mediaFiles:fresh}]));
  expect(result.current.session?.queue).toEqual([fresh[1],fresh[0]]);
  expect(result.current.session?.track).toBe(fresh[0]);
  expect(actions("set")).toHaveLength(1);
  expect(actions("edit")[1]).toMatchObject({refresh:[[0,{mediaId:"second"}],[1,{mediaId:"first"}]]});
});

it("重载目录首次读取异常时重试一次，重试成功保留后台播放", async () => {
  const { result, invoke, actions } = suite(state({catalog:[[work.id,a.relativePath]]}));
  invoke.mockRejectedValueOnce(new Error("temporarily busy"));
  await waitFor(() => expect(result.current.session?.track).toBe(a));
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(actions("stop")).toHaveLength(0);
  expect(actions("set")).toHaveLength(0);
});

it("目录重读仍失败时只停止已经核对的版本，提示用户重新打开作品", async () => {
  const { invoke, actions, opts } = suite(state({revision:42,catalog:[[work.id,a.relativePath]]}));
  invoke.mockRejectedValue(new Error("temporarily busy"));
  await waitFor(() => expect(opts.onError).toHaveBeenCalledWith(expect.stringContaining("重新打开")));
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(actions("stop")).toEqual([{op:"stop",revision:42}]);
});

it("在目录读取重试前新开播放，旧的读取和停止操作均取消", async () => {
  const { start, invoke, actions, result } = suite(state({revision:43,catalog:[[work.id,b.relativePath]]}));
  invoke.mockRejectedValueOnce(new Error("temporarily busy"));
  await waitFor(() => expect(invoke).toHaveBeenCalledOnce());
  start();
  await act(async () => { await new Promise(resolve => setTimeout(resolve,220)); });
  expect(invoke).toHaveBeenCalledOnce();
  expect(result.current.session?.track).toBe(a);
  expect(actions("stop")).toHaveLength(0);
});

it("原生迷你栏不创建网页音频对象，丢弃隐藏期间旧值并在前台刷新",()=>{
  vi.stubGlobal("dlsitePlayer",{isTauri:true,isMobile:true});
  const clock=audioClock(vi.fn());
  const {container}=render(<MobileMini nativeClock={clock} currentMediaType="audio" currentMediaUrl="native:test"
    workTitle="海边" creator={null} trackName="01.wav" coverPath={null} playing durationSeconds={40}
    currentTime={0} togglePlay={vi.fn()}/>);
  expect(container.querySelector("audio")).toBeNull();
  const buffer = () => container.querySelector<HTMLElement>(".mobile-mini-buffer")!.style.getPropertyValue("--buffered-ranges");
  act(()=>clock.update(20, 25));
  expect(buffer()).toContain("50% 62.5%");
  expect(container.querySelector(".mobile-mini-progress")).toHaveStyle({transform:"scaleX(0.5)"});
  const hidden=vi.spyOn(document,"hidden","get").mockReturnValue(true);
  act(()=>clock.update(30, 40));
  expect(buffer()).toContain("50% 62.5%");
  expect(container.querySelector(".mobile-mini-progress")).toHaveStyle({transform:"scaleX(0.5)"});
  hidden.mockReturnValue(false);
  fireEvent(document,new Event("visibilitychange"));
  expect(container.querySelector(".mobile-mini-progress")).toHaveStyle({transform:"scaleX(0.75)"});
  expect(buffer()).toContain("75% 100%");
  act(() => clock.update(30));
  expect(buffer()).toBe("");
});

it("原生迷你栏复用时钟切到离线副本时清除缓冲，进度继续更新", () => {
  const clock = audioClock(vi.fn());
  const mini = (offline: boolean) => (
    <PlaybackScrubContext.Provider value={{ offline, mediaUrl: "native:test", transport: { current: null } }}>
      <MobileMini nativeClock={clock} currentMediaType="audio" currentMediaUrl="native:test"
        workTitle="海边" creator={null} trackName="01.wav" coverPath={null} playing durationSeconds={40}
        currentTime={0} togglePlay={vi.fn()} />
    </PlaybackScrubContext.Provider>
  );
  const { container, rerender } = render(mini(false));
  const buffer = () => container.querySelector<HTMLElement>(".mobile-mini-buffer")!.style.getPropertyValue("--buffered-ranges");
  act(() => clock.update(10, 20));
  expect(buffer()).toContain("25% 50%");
  rerender(mini(true));
  expect(buffer()).toBe("");
  act(() => clock.update(30, 40));
  expect(buffer()).toBe("");
  expect(container.querySelector(".mobile-mini-progress")).toHaveStyle({ transform: "scaleX(0.75)" });
  rerender(mini(false));
  act(() => clock.update(20, 30));
  expect(buffer()).toContain("50% 75%");
});

it("诊断页显示真实系统音频状态和序号，不显示作品名或链接",async()=>{
  const {emit}=suite();
  window.dlsitePlayer.diagnostics={record:vi.fn(),clear:vi.fn(),list:vi.fn(async()=>[])};
  render(<PlaybackDiagnostics/>);
  emit(state({index:1}));
  expect(await screen.findByText("系统音频 · AVPlayer")).toBeVisible();
  expect(screen.getByText("播放中 · 第 2 / 3 项")).toBeVisible();
  expect(document.body.innerText||"").not.toContain(work.title);
});

it("重新授权时只传地址发生变化的条目，保留当前解码器和进度", () => {
  const {result,actions,emit,start}=suite();
  const revision=start();
  emit(state({revision,positionMs:8691}));
  const newA={...a,url:a.url+"?version=2"};
  act(()=>result.current.reconcileWorks([{...work,mediaFiles:[newA,b,c]}]));
  expect(actions("edit")).toHaveLength(1);
  expect(actions("edit")[0]).toMatchObject({baseRevision:revision,refresh:[[0,{url:newA.url,workId:work.id}]]});
  expect(actions("update")).toHaveLength(0);
  expect(actions("set")).toHaveLength(1);
  expect(result.current.transport.clock.position()).toBeCloseTo(8.691);
});

it("跨作品追加、插入、移除、移动只传变更，后台切歌到达后能跟上当前项", () => {
  const { result, actions, emit, start } = suite();
  const revision = start();
  emit(state({revision}));
  const otherTrack = {...a,path:"another/01.wav",url:"another"};
  const other = {...work,id:"local:another",mediaFiles:[otherTrack]};
  act(() => result.current.enqueue(other, otherTrack, "end"));
  const inserted = item("new.wav");
  act(() => result.current.enqueue(work, inserted, "next"));
  act(() => result.current.reconcileWorks([work]));
  act(() => result.current.queueActions.move(3,1));
  const edits = actions("edit").filter(e => e.op === "edit");
  expect(edits).toHaveLength(4);
  expect(edits[0]).toMatchObject({baseRevision:revision,splice:{at:3,remove:0,insert:[{workId:other.id,url:otherTrack.url}]}});
  expect(edits[1]).toMatchObject({baseRevision:edits[0].revision,splice:{at:1,remove:0,insert:[{url:inserted.url}]}});
  expect(edits[2]).toMatchObject({baseRevision:edits[1].revision,splice:{at:1,remove:1,insert:[]}});
  expect(edits[3]).toMatchObject({baseRevision:edits[2].revision,move:[3,1]});
  expect(result.current.transport.clock.position()).toBe(12);
  emit(state({revision:edits[3].revision,index:1,queueLength:4,positionMs:1450,id:2}));
  expect(result.current.session?.work.id).toBe(other.id);
  expect(result.current.session?.track).toBe(otherTrack);
  expect(result.current.transport.clock.position()).toBeCloseTo(1.45);
  expect(actions("select")).toHaveLength(0);
  expect(actions("update")).toHaveLength(0);
  expect(actions("set")).toHaveLength(1);
});

it("混合变更回退完整快照，不能忽略同名文件的作品归属、封面和播放地址变化", () => {
  const original: PlaybackSession = { work, track:a, queue:[a,b,c], queueIndex:0, repeatMode:"off" };
  const samePath = {...work,id:"other"};
  expect(queueDifference(original, {...original,owners:new Map([[b,samePath]])})).toBe("update");
  expect(queueDifference(original, {...original,queue:[a,{...b,streamUrl:"new"}]})).toBe("update");
  expect(queueDifference(original, {...original,queue:[c,a,b],queueIndex:1})).toEqual({move:[2,0]});
  expect(queueDifference(original, {...original,queue:[c,b,a],queueIndex:2})).toEqual({order:[2,1,0]});
  expect(queueDifference(original, {...original,work:{...work,coverPath:"art"}}))
    .toMatchObject({refresh:[[0,{artwork:"art"}],[1,{artwork:"art"}],[2,{artwork:"art"}]]});
  const { start, actions, result } = suite();
  start();
  act(() => result.current.reconcileWorks([{...work,mediaFiles:[a,{...b,streamUrl:"new"}]}]));
  expect(actions("update")).toHaveLength(1);
  expect(actions("update")[0]).toMatchObject({tracks:[{url:a.url},{url:"new"}]});
  expect(actions("set")).toHaveLength(1);
});

it("移除的行刚好已被后台选中，恢复旧版本和实际播放位置，下一次控制仍可用", async () => {
  const { start, actions, result, emit, command } = suite();
  const revision = start();
  emit(state({revision}));
  const actual = state({revision,index:1,sequence:3,id:2,positionMs:2430});
  command.mockRejectedValueOnce(new Error("edit conflict")).mockResolvedValueOnce(actual);
  await act(async () => result.current.reconcileWorks([{...work,mediaFiles:[a,c]}]));
  expect(actions("edit")[0]).toMatchObject({splice:{at:1,remove:1,insert:[]}});
  expect(result.current.session?.queue).toEqual([a,b,c]);
  expect(result.current.session?.track).toBe(b);
  expect(result.current.transport.clock.position()).toBeCloseTo(2.43);
  expect(actions("set")).toHaveLength(1);
  expect(actions("select")).toHaveLength(0);
  expect(actions("stop")).toHaveLength(0);
  act(() => result.current.transport.toggle());
  expect(actions("toggle")).toEqual([{op:"toggle",revision}]);
});

it.each([
  [1, "web"], [1, "loading"], [1, "paused"], [1, "error"], [1, "playing"], [0, "paused"], [0, "web"],
] as const)("刷新后的队列编辑被拒，恢复第 %i 行 %s 时只在同轨保留原解码器", async (index, phase) => {
  const { result, actions, emit, command, opts } = suite();
  const album = { ...work, sourceType: "kikoeru" as const, id: "kikoeru:root-3:99",
    mediaFiles: [a, b, c].map((row, i) => ({ ...row, id: String(i) })) };
  act(() => result.current.start({ work: album, track: album.mediaFiles[0] }));
  const first = actions("set")[0];
  if (first.op !== "set") throw Error("未建立原生队列");
  emit(state({ revision: first.revision }));
  const key = result.current.transport.key;
  const fresh = { ...album, mediaFiles: album.mediaFiles.map(row => ({ ...row, url: row.url + "?new" })) };
  command.mockImplementation(async request => request.op === "edit" || request.op === "update"
    ? state({ revision: request.revision, sequence: 2 }) : null);
  await act(async () => result.current.enqueue(fresh, fresh.mediaFiles[2], "end"));
  const edit = actions("edit")[0] ?? actions("update")[0];
  if (edit.op !== "edit" && edit.op !== "update") throw Error("未同步目录");
  expect(result.current.session?.webSource).toBe(album.mediaFiles[0]);
  const same = index === 0;
  const actual = state({ revision: edit.revision, sequence: 4, id: index + 1, index, phase, positionMs: 2430,
    pausedAfterStart: same && phase === "paused", autoplay: phase !== "paused" && phase !== "error",
    code: phase === "web" ? "decode" : phase === "error" ? "permission" : undefined });
  result.current.transport.clock.transport.preview(32);
  command.mockRejectedValueOnce(new Error("edit conflict")).mockResolvedValueOnce(actual);
  await act(async () => result.current.queueActions.remove!(1));
  const { session, transport } = result.current;
  expect(session?.track).toBe(fresh.mediaFiles[index]);
  expect(session?.webSource).toBe(same ? album.mediaFiles[0] : undefined);
  expect(transport.key === key).toBe(same);
  expect(transport.started).toBe(phase === "playing" || (same && phase === "paused"));
  expect(transport.pausedAfterStart).toBe(same && phase === "paused");
  expect(transport.clock.transport.previewing).toBe(same);
  if (phase === "web") expect(transport.fallback).toMatchObject({ key: transport.key, positionMs: 2430 });
  else if (!same) expect(transport.clock.position()).toBeCloseTo(2.43);
  expect(opts.onAudioFallback).toHaveBeenCalledTimes(same && phase === "web" ? 1 : 0);
  expect(actions("set")).toHaveLength(1);
  expect(actions("select")).toHaveLength(0);
  expect(actions("stop")).toHaveLength(phase === "web" ? 1 : 0);
});

it.each(["next", "select"] as const)("队列编辑被拒时紧接着按 %s，仍要同步后台实际播放的曲目和版本", async op => {
  const { start, result, command, emit, actions } = suite();
  const revision = start();
  emit(state({ revision }));
  let finish!: () => void;
  const rejected = new Promise<null>(resolve => { finish = () => resolve(null); });
  command.mockImplementation(async request => {
    if (request.op === op) return rejected;
    if (request.op === "snapshot") {
      await rejected;
      return state({ revision, sequence: 4, index: 1, id: 2, positionMs: 3200 });
    }
    return null;
  });
  // B became active in the background. Removing it and the following
  // command against the unconfirmed revision both fail on the host.
  act(() => result.current.queueActions.remove!(1));
  act(() => result.current.transport.issue(op === "select" ? { op, index: 1 } : { op }));
  await act(async () => {});
  await act(async () => finish());
  expect(result.current.session?.track).toBe(b);
  expect(result.current.transport.clock.position()).toBe(3.2);
  act(() => result.current.transport.toggle());
  expect(actions("toggle")).toEqual([{ op: "toggle", revision }]);
  expect(actions("set")).toHaveLength(1);
});

it.each(["读取目录时后台停止", "清理缺失项时后台停止", "清理缺失项时主动停止"])(
  "连续编辑被拒，恢复旧队列期间%s，播放栏和后台都应停止", async during => {
    const { start, result, command, invoke, emit, opts, actions, subscribers } = suite();
    const revision = start();
    emit(state({ revision }));
    // The decoder reached B before its removal. Both that edit and the
    // following repeat change now target a layout the host cannot apply.
    let actual = state({ revision, sequence: 2, index: 1, catalog: [
      [work.id, a.relativePath], [work.id, b.relativePath], [work.id, c.relativePath],
    ] });
    const stop = () => {
      actual = state({ revision: actual.revision, sequence: 4, phase: "stopped", autoplay: false, queueLength: 0 });
      for (const receive of subscribers) receive(actual);
    };
    let confirm!: (s: NativeAudioState) => void;
    const reply = new Promise<NativeAudioState>(resolve => { confirm = resolve; });
    command.mockImplementation(async request => {
      if (request.op === "snapshot") return actual;
      if (request.op === "edit" && "retain" in request) {
        if (during === "清理缺失项时后台停止") stop();
        else {
          actual = state({ revision: request.revision, index: 1, queueLength: 2, sequence: 3 });
          return reply;
        }
      }
      if (request.op === "stop") {
        await reply;
        if (request.revision === actual.revision) {
          stop();
          return actual;
        }
      }
      return null;
    });
    invoke.mockImplementation(async () => {
      if (during === "读取目录时后台停止") stop();
      return [{ ...work, mediaFiles: [a, b] }];
    });
    act(() => result.current.queueActions.remove!(1));
    act(() => result.current.queueActions.cycleRepeat!());
    await act(async () => {});
    if (during === "清理缺失项时主动停止") {
      act(() => result.current.stop());
      await act(async () => confirm(actual));
      expect(actions("stop").at(-1)).toEqual({ op: "stop", revision: actual.revision });
    } else {
      expect(opts.onStopped).toHaveBeenCalledOnce();
      expect(actions("stop")).toHaveLength(0);
    }
    expect(result.current.session).toBeNull();
    expect(actual.phase).toBe("stopped");
  });

it("队列版本不一致后只读同步，迟到的结果不覆盖新播放", async () => {
  const { start, actions, result, emit, command } = suite();
  const revision = start();
  emit(state({revision}));
  let resolve!: (saved: NativeAudioState) => void;
  command.mockResolvedValueOnce(null).mockImplementationOnce(() => new Promise(done => {resolve = done;}));
  await act(async () => result.current.queueActions.move(0,1));
  act(() => result.current.stop());
  act(() => result.current.start({work,track:b}));
  await act(async () => resolve(state({revision,index:0,sequence:3})));
  expect(result.current.session?.track).toBe(b);
  expect(actions("update")).toHaveLength(0);
  expect(actions("set")).toHaveLength(2);
});

it.each([true,false])("编辑失败紧接停止仅补停本会话旧版本，属于本会话 %s", async sameSession => {
  const { start, actions, result, emit, command } = suite();
  const revision = start();
  emit(state({revision}));
  let reject!: (error: Error) => void;
  command.mockImplementation(async request => {
    if (request.op === "edit") return new Promise((_, fail) => { reject = fail; });
    if (request.op === "snapshot") return state({revision:sameSession ? revision : revision - 1,index:1,sequence:3});
    return null;
  });
  act(() => result.current.reconcileWorks([{...work,mediaFiles:[a,c]}]));
  const changed = actions("edit")[0];
  if (changed.op !== "edit") throw Error("not an edit");
  act(() => result.current.stop());
  await act(async () => reject(new Error("active removal")));
  const expected = [{op:"stop",revision:changed.revision}];
  if (sameSession) expected.push({op:"stop",revision});
  expect(actions("stop")).toEqual(expected);
  expect(result.current.session).toBeNull();
});

it("全量队列按作品和元数据复用首条记录，跨作品、换封面及新请求保持独立", () => {
  const other = {...work, id:"local:another"};
  const updated = {...work, coverPath:"updated"};
  const queue = [a, b, c, item("04.wav"), item("05.wav"), item("06.wav")];
  const owners = new Map([[b,other], [c,{...work}], [queue[3],updated], [queue[4],other], [queue[5],updated]]);
  const session: PlaybackSession = {work,track:a,queue,owners,queueIndex:0,repeatMode:"off"};
  const rows = queueTracks(session);
  expect(rows.map(row => "workRef" in row ? row.workRef : null)).toEqual([null,null,0,null,1,3]);
  expect(rows[2]).toMatchObject({workId:work.id,type:"video",url:c.url,workRef:0});
  expect(rows[3]).toMatchObject({artwork:"updated"});
  expect(rows[4]).toMatchObject({workId:other.id,workRef:1});
  expect(queueTracks({...session,queue:[queue[4]]})[0]).toMatchObject({workId:other.id,album:other.title});
  const change = queueDifference(session,{...session,queue:[...queue,item("07.wav")]});
  expect(change).toMatchObject({splice:{insert:[{workId:work.id,album:work.title}]}});
});

it("同作品万首首次下发时长封面只传一份，音轨地址和顺序逐项保留", () => {
  const queue = Array.from({length:10_000}, (_, i) => item(i + ".wav"));
  const coverPath = "http://127.0.0.1:45000/kuma/" + "q".repeat(44_000);
  const rows = queueTracks({work:{...work,coverPath}, track:queue[0], queue, queueIndex:0, repeatMode:"off"});
  expect(rows[0]).toMatchObject({artwork:coverPath,artist:work.creator,album:work.title});
  expect(rows.slice(1).every((row, i) => "workRef" in row && row.workRef === 0 && row.url === queue[i+1].url &&
    !("artwork" in row) && !("artist" in row) && !("album" in row))).toBe(true);
  expect(new TextEncoder().encode(JSON.stringify(rows)).length).toBeLessThan(2_000_000);
});

it("万项队列的单次增删、拖动和分散刷新请求按变更规模传输", () => {
  const queue = Array.from({length:10_000}, (_, i) => item(String(i).padStart(5, "0") + ".wav"));
  const original: PlaybackSession = { work, track:queue[0], queue, queueIndex:0, repeatMode:"off" };
  const changed = queue.slice();
  changed[0] = {...queue[0],streamUrl:"new-first"};
  changed[9999] = {...queue[9999],streamUrl:"new-last"};
  const append = item("10000.wav");
  const scenarios = {
    append: [...queue,append],
    insert: [queue[0],append,...queue.slice(1)],
    remove: queue.slice(0,-1),
    move: [queue[0],...queue.slice(2),queue[1]],
    refresh: changed,
  };
  const baseRevision = 1_797_696_936_438_000;
  const common = {revision:baseRevision + 1,repeatMode:original.repeatMode};
  const bytes = (v: NativeRequest) => new TextEncoder().encode(JSON.stringify(v)).length;
  const measurements: Record<string,number[]> = {};
  for (const [name, next] of Object.entries(scenarios)) {
    const after = {...original,queue:next};
    const patch = queueDifference(original, after);
    if (typeof patch === "string") throw new Error(name);
    const before = name === "move"
      ? bytes({op:"edit",baseRevision,...common,order:[0,...queue.slice(2).map((_,i) => i+2),1]})
      : bytes({op:"update",index:0,...common,tracks:queueTracks(after).map(row => {
          if (!("workRef" in row)) return row;
          const {workRef, ...media} = row;
          return {...media, artist:work.creator ?? "", album:work.title ?? "", artwork:work.coverPath};
        })});
    const now = bytes({op:"edit",baseRevision,...common,...patch});
    measurements[name] = [before, now];
    expect(now).toBeLessThan(1024);
    expect(now).toBeLessThan(before / 100);
  }
  console.info("10000 tracks, JSON bytes [Build 5, Build 6]", measurements);
  expect(queueDifference(original, {...original,queue:queue.map(t => ({...t,url:"new"}))})).toBe("update");
});

it("原生待播队列先留在暂停状态，手动播放后只更新播放意图", () => {
  const {result,actions,emit}=suite();
  act(()=>result.current.enqueue(work,b,"next"));
  const first=actions("set")[0] as {revision:number;autoplay:boolean};
  expect(first.autoplay).toBe(false);
  expect(result.current.transport.playing).toBe(false);
  act(()=>result.current.transport.toggle());
  emit(state({revision:first.revision,index:0,phase:"playing"}));
  expect(result.current.session?.waitingForPlay).toBe(false);
  expect(actions("set")).toHaveLength(1);
  expect(actions("toggle")).toHaveLength(1);
});

it("只传索引给原生重排，Rust 随机播放按作品区分重名文件", async () => {
  const {result,start}=suite();
  start();
  const other={...work,id:"another",mediaFiles:[{...a,path:"other",url:"other"}]};
  act(()=>result.current.enqueue(other,other.mediaFiles[0],"end"));
  const shuffleQueue=vi.fn(async()=>[0,3,1]);
  window.dlsitePlayer.shuffleQueue=shuffleQueue;
  await act(async()=>result.current.queueActions.shuffle!());
  expect(shuffleQueue).toHaveBeenCalledWith({current:0,tracks:[[0,"01.wav"],[0,"02.m4a"],null,[1,"01.wav"]]});
  expect(result.current.session?.queue.map(item=>item.path)).toEqual(["01.wav","other","02.m4a"]);
  act(()=>result.current.queueActions.restore!());
  expect(result.current.session?.queue.map(item=>item.path)).toEqual(["01.wav","02.m4a","03.mp4","other"]);
});

it("打乱结果迟到后不能把刚切过的歌改回原曲", async () => {
  const {result,start}=suite();
  start();
  let done!:(order:number[])=>void;
  window.dlsitePlayer.shuffleQueue=()=>new Promise(resolve=>{done=resolve;});
  act(()=>result.current.queueActions.shuffle!());
  act(()=>result.current.playAt(1));
  await act(async()=>done([0,1]));
  expect(result.current.session?.track).toBe(b);
  expect(result.current.session?.beforeShuffle).toBeUndefined();
});

it("文件夹和普通临时队列即使顺序相同也要更新来源，不换播放中的文件", () => {
  const { actions, result } = suite();
  window.dlsitePlayer.queueHistory = { read: vi.fn(), save: vi.fn(), forget: vi.fn() };
  act(() => result.current.start({work, track: a, queue: [a, b], fromFileTree: true}));
  expect(actions("set")[0]).toMatchObject({history: {kind: "fileTree"}});
  act(() => result.current.start({work, track: a, queue: [a, b]}));
  expect(actions("edit").at(-1)).toMatchObject({history: {kind: "selection"}});
  expect(actions("set")).toHaveLength(1);
});

it("原生切歌只发选择指令，手动顺序由 Rust 保存，重复模式无需重传轨道", () => {
  const {start,actions,result}=suite();
  const save=vi.fn();
  window.dlsitePlayer.queueHistory={read:vi.fn(),save,forget:vi.fn()};
  start();
  expect(actions("set")[0]).toMatchObject({history:{kind:"natural"}});
  act(()=>result.current.queueActions.move(1,0));
  expect(actions("edit").at(-1)).toMatchObject({history:{kind:"manual"},move:[1,0]});
  act(()=>result.current.queueActions.cycleRepeat?.());
  expect(actions("edit").at(-1)).toMatchObject({history:{kind:"cursor"}});
  act(()=>result.current.playAt(0));
  expect(actions("select").at(-1)).toMatchObject({index:0});
  expect(actions("set")).toHaveLength(1);
  expect(actions("edit")).toHaveLength(2);
  expect(save).not.toHaveBeenCalled();
  expect(localStorage.length).toBe(0);
});

it("切歌未确认时重读目录和切换循环不重复选择或重载", async () => {
  const { command, actions, result, start, emit } = suite();
  const revision = start();
  emit(state({ revision }));
  let finish!: (v: NativeAudioState) => void;
  command.mockReturnValueOnce(new Promise(done => { finish = done; }));
  act(() => result.current.start({work,track:b}));
  act(() => result.current.reconcileWorks([{...work,mediaFiles:[{...a},{...b},c]}]));
  emit(state({ revision, sequence: 2, index:0 }));
  expect(result.current.session?.queueIndex).toBe(1);
  act(() => result.current.queueActions.cycleRepeat!());
  const edit = actions("edit")[0];
  expect(edit).toMatchObject({baseRevision:revision,repeatMode:"all"});
  await act(async () => finish(state({ revision,sequence:3,index:1 })));
  expect(actions("set")).toHaveLength(1);
  expect(actions("select")).toHaveLength(1);
  expect(actions("update")).toHaveLength(0);
  expect(result.current.session?.queueIndex).toBe(1);
});

it("同版本连续选曲只认最新选择，回执前到达的更新系统事件优先", async () => {
  const { command, actions, result, start, emit } = suite();
  const revision = start();
  emit(state({revision}));
  const replies: ((v: NativeAudioState) => void)[] = [];
  command.mockImplementation(() => new Promise(done => { replies.push(done); }));
  act(() => result.current.playAt(1));
  act(() => result.current.playAt(0));
  await act(async () => replies[0](state({revision, sequence:2, index:1})));
  expect(result.current.session?.track).toBe(a);
  emit(state({revision, sequence:4, index:1, positionMs:7100}));
  await act(async () => replies[1](state({revision, sequence:3, index:0})));
  expect(result.current.session?.track).toBe(b);
  expect(result.current.transport.clock.position()).toBe(7.1);
  expect(actions("select")).toHaveLength(2);
  expect(actions("set")).toHaveLength(1);
});

it("选择被拒时回读实际播放位置，拒绝结果不造成新的加载", async () => {
  const { command, actions, result, start, emit } = suite();
  const revision = start();
  emit(state({revision}));
  command.mockRejectedValueOnce(new Error("rejected"))
    .mockResolvedValueOnce(state({revision,sequence:2,index:0,positionMs:2400}));
  await act(async () => result.current.playAt(1));
  expect(result.current.session?.track).toBe(a);
  expect(result.current.transport.clock.position()).toBe(2.4);
  expect(actions("select")).toHaveLength(1);
  expect(actions("set")).toHaveLength(1);
});

it("随机中将已在下一位的曲目设为下一首，也能保存更新后的原始顺序", () => {
  const { actions, result } = suite();
  window.dlsitePlayer.queueHistory = { read: vi.fn(), save: vi.fn(), forget: vi.fn() };
  const third = item("03.ogg");
  const album = { ...work, mediaFiles: [a, b, third] };
  act(() => result.current.reconnect({
    work: album, track: a, queueIndex: 0, repeatMode: "off", queueMode: "manual",
    queue: [a, b, third], beforeShuffle: [a, third, b],
  }));
  act(() => result.current.enqueue(album, b, "next"));
  expect(result.current.session?.queue).toEqual([a, b, third]);
  expect(result.current.session?.beforeShuffle).toEqual([a, b, third]);
  expect(actions("set")).toHaveLength(1);
  expect(actions("edit").at(-1)).toMatchObject({
    history: { kind: "shuffled", manual: ["0:audio:01.wav", "0:audio:02.m4a", "0:audio:03.ogg"] },
  });
  expect(actions("select")).toHaveLength(0);
});

it.each(["移除同名项", "同编号移除前项", "更新地址并改名", "移除当前项"])("暂停后刷新目录%s，当前解码器不会自行重播", mode => {
  const first = { ...a, id: mode === "同编号移除前项" ? "second" : "first" };
  const second = { ...a, id: "second", path: "alternate", url: a.url + "?v=2" };
  const album = { ...work, sourceType: "kikoeru" as const, mediaFiles: [first, second] };
  const { result, actions, emit } = suite();
  act(() => result.current.start({ work: album, track: second }));
  const { revision } = actions("set")[0] as { revision: number };
  emit(state({ revision, index: 1, queueLength: 2 }));
  emit(state({ revision, index: 1, queueLength: 2, sequence: 2, phase: "paused", autoplay: false }));
  const retained = mode === "移除当前项" ? first : mode === "更新地址并改名"
    ? { ...second, relativePath: "new.wav", path: "new", url: a.url + "?v=3" } : second;
  act(() => result.current.reconcileWorks([{ ...album, mediaFiles: [{ ...retained }] }]));
  expect(actions("set")).toHaveLength(1);
  expect(result.current.transport.clock.position()).toBe(12);
  expect(result.current.transport.playing).toBe(false);
  expect(result.current.transport.started).toBe(true);
});

it("同名同编号但地址不同的条目互换时，完整更新以保留后台真实播放项", () => {
  const first = { ...a, id: "same" };
  const second = { ...first, url: a.url + "?2", path: "second" };
  const album = { ...work, sourceType: "kikoeru" as const, mediaFiles: [first, second, b] };
  const { result, actions } = suite();
  act(() => result.current.start({ work: album, track: b }));
  act(() => result.current.reconcileWorks([{ ...album, mediaFiles: [{ ...second }, { ...first }, { ...b }] }]));
  expect(actions("update")).toHaveLength(1);
  expect(actions("edit")).toHaveLength(0);
});

it.each(["普通", "临时", "混合", "共用网关"])("%s队列中重名同编号的音轨换序后，点另一首不会继续原曲", async mode => {
  const first = { ...a, id: "same" };
  const second = { ...first, path: "second", url: mode === "共用网关" ? a.url : a.url + "?2" };
  const album = { ...work, id: "kikoeru:root-1:9", sourceType: "kikoeru" as const, mediaFiles: [first, second] };
  const fresh = { ...album, mediaFiles: [{ ...second }, { ...first }] };
  const { result, command, emit } = suite();
  act(() => result.current.start({ work: album, track: first, queue: mode === "临时" ? album.mediaFiles : undefined }));
  if (mode === "混合") act(() => result.current.enqueue(work, b, "end"));
  const initial = command.mock.calls.at(-1)![0];
  if (initial.op === "snapshot") throw Error("missing queue");
  const queueLength = result.current.session!.queue.length;
  emit(state({ revision: initial.revision, queueLength }));
  emit(state({ revision: initial.revision, queueLength, sequence: 2, phase: "paused", autoplay: false }));
  command.mockImplementation(async request => {
    if (request.op !== "set" && request.op !== "update") return null;
    // Updating a queue keeps the host's decoder, following its unique URL across a reorder.
    const same = request.op === "update";
    const index = same ? request.tracks.findIndex(row => row.url === first.url) : request.index;
    return state({ revision: request.revision, index, queueLength, id: same ? 1 : 2,
      phase: same ? "paused" : "playing", autoplay: !same, positionMs: same ? 12000 : 0 });
  });
  await act(async () => result.current.start({ work: fresh, track: fresh.mediaFiles[0] }));
  expect(result.current.session?.track.path).toBe(second.path);
  expect(result.current.transport.playing).toBe(true);
  expect(command.mock.calls.at(-1)?.[0]).toMatchObject({ op: "set", autoplay: true, index: mode === "临时" || mode === "混合" ? 1 : 0 });
});

it("换序后多个同名项仍共用一个链接，不能把相同旧序号当作正在播放的那一项", () => {
  const first = { ...a, id: "same" };
  const second = { ...first };
  const third = { ...first, path: "third", url: a.url + "?3" };
  const album = { ...work, sourceType: "kikoeru" as const, mediaFiles: [first, second, third] };
  const fresh = { ...album, mediaFiles: [{ ...third }, { ...first }, { ...second }] };
  const { result, actions } = suite();
  act(() => result.current.start({ work: album, track: second }));
  act(() => result.current.start({ work: fresh, track: fresh.mediaFiles[1] }));
  expect(actions("set")[1]).toMatchObject({ index: 1, autoplay: true });
});

it("网页接管后目录同名项换序，主动切到另一项时不沿用原解码器的回退状态", () => {
  const first = { ...a, id: "same" };
  const second = { ...first, url: a.url + "?2", path: "second" };
  const album = { ...work, sourceType: "kikoeru" as const, mediaFiles: [first, second] };
  const { result, actions, emit } = suite();
  act(() => result.current.start({ work: album, track: first }));
  const { revision } = actions("set")[0] as { revision: number };
  emit(state({ revision, phase: "web", code: "decode", autoplay: false, positionMs: 18000, queueLength: 2 }));
  act(() => result.current.reconcileWorks([{ ...album, mediaFiles: [{ ...second }, { ...first }] }], first));
  expect(result.current.transport.fallback?.positionMs).toBe(18000);
  act(() => result.current.playAt(0));
  expect(result.current.transport.fallback).toBeNull();
  expect(result.current.transport.active).toBe(true);
  expect(actions("set")).toHaveLength(2);
});

it("同名同编号的目录条目即使共用播放地址，重排时也要移动对应的原始序号", () => {
  const first = { ...a, id: "same" };
  const second = { ...first, path: "second" };
  const album = { ...work, mediaFiles: [first, second] };
  const original: PlaybackSession = { work: album, track: first, queue: [first, second], queueIndex: 0, repeatMode: "off" };
  expect(queueDifference(original, { ...original, queue: [second, first], queueIndex: 1 })).toEqual({ move: [0, 1] });
});

it("换队列时改选同名同编号的另一项，不沿用原项的播放进度和启动标记", () => {
  const first = { ...a, id: "same" };
  const second = { ...first, path: "second", url: "second" };
  const album = { ...work, mediaFiles: [first, second] };
  const { result, actions, emit } = suite();
  act(() => result.current.start({ work: album, track: first }));
  const initial = actions("set")[0];
  if (initial.op !== "set") throw Error("missing native load");
  emit(state({ revision: initial.revision, queueLength: 2 }));
  const key = result.current.transport.key;
  act(() => result.current.start({ work: album, track: second, queue: [second] }));
  expect(actions("set")[1]).toMatchObject({ index: 0, tracks: [{ url: second.url, occurrence: 1 }] });
  expect(actions("update")).toHaveLength(0);
  expect(result.current.transport.key).not.toBe(key);
  expect(result.current.transport.started).toBe(false);
  expect(result.current.transport.clock.position()).toBe(0);
});

it("重载后同名同编号音轨按原目录序号恢复，不用队列顺序猜测", async () => {
  const first = { ...a, id: "same" };
  const second = { ...first, path: "second", url: "renewed" };
  const video = { ...first, type: "video" as const };
  const album = { ...work, mediaFiles: [first, video, second] };
  const saved = state({ revision: 61, queueLength: 2, catalog: [
    [album.id, a.relativePath, "audio", "same", 1],
    [album.id, a.relativePath, "audio", "same", 0],
  ] });
  const { invoke, result, actions } = suite(saved);
  invoke.mockResolvedValue([album]);
  await waitFor(() => expect(result.current.session?.track).toBe(second));
  expect(result.current.session?.queue).toEqual([second, first]);
  expect(queueTracks(result.current.session!).map(row => row.occurrence ?? 0)).toEqual([1, 0]);
  expect(actions("stop")).toHaveLength(0);
  expect(actions("edit")).toHaveLength(0);
  expect(actions("set")).toHaveLength(0);
  // Missing directory occurrence or ambiguous legacy ID must not select its twin.
  expect(await liveSession(state({ catalog: [[album.id, a.relativePath, "audio", "same"]] }))).toBeNull();
  invoke.mockResolvedValue([{ ...album, mediaFiles: [first] }]);
  expect(await liveSession(saved)).toBeNull();
});

it.each([0, 1])("重载只剔除缺失的作品和文件，按原生确认的下标 %i 和新版本继续控制", async index => {
  const saved = state({ revision: 62, index: 1, queueLength: 4, repeatMode: "all", catalog: [
    ["missing", "gone.wav"], [work.id, a.relativePath], [work.id, "gone.wav"], [work.id, b.relativePath],
  ] });
  const { result, actions, command, emit } = suite(saved);
  window.dlsitePlayer.queueHistory = { read: vi.fn(), save: vi.fn(), forget: vi.fn() };
  command.mockImplementation(async request => {
    if (request.op === "snapshot") return saved;
    if (request.op !== "edit") return null;
    return state({ revision: request.revision, index, sequence: 3, queueLength: 2, positionMs: 23700 });
  });
  await waitFor(() => expect(result.current.session?.track).toBe([a, b][index]));
  expect(result.current.session?.queue).toEqual([a, b]);
  expect(result.current.session?.queueIndex).toBe(index);
  expect(result.current.transport.clock.position()).toBe(23.7);
  expect(actions("edit")).toMatchObject([{
    baseRevision: 62, retain: [1, 3], repeatMode: "all", history: { kind: "selection" },
  }]);
  const edit = actions("edit")[0];
  if (edit.op !== "edit") throw new Error("未同步原生队列");
  expect(edit.revision).toBeGreaterThan(saved.revision);
  emit(state({ revision: saved.revision, index: 1 - index, sequence: 4 }));
  expect(result.current.session?.track).toBe([a, b][index]);
  act(() => result.current.transport.issue({ op: "pause" }));
  expect(actions("pause")).toEqual([{ op: "pause", revision: edit.revision }]);
  expect(actions("stop")).toHaveLength(0);
  expect(actions("set")).toHaveLength(0);
  expect(actions("select")).toHaveLength(0);
});

it.each(["缺失", "权限失效", "编辑期间切到缺失项", "编辑被拒绝"])("重载时当前项%s，仅停止已核对的版本", async reason => {
  let saved = state({ revision: 63, queueLength: 2, index: reason === "缺失" ? 1 : 0,
    ...(reason === "权限失效" ? { code: "permission", phase: "error" } : {}),
    catalog: [[work.id, a.relativePath], [work.id, "gone.wav"]],
  });
  const { command, actions, result, opts } = suite(saved);
  command.mockImplementation(async request => {
    if (request.op === "snapshot") return saved;
    if (request.op === "edit" && reason === "编辑期间切到缺失项") saved = { ...saved, index: 1 };
    return null;
  });
  await waitFor(() => expect(actions("stop")).toEqual([{ op: "stop", revision: 63 }]));
  expect(actions("edit")).toHaveLength(reason.startsWith("编辑") ? 1 : 0);
  expect(opts.onError).toHaveBeenCalledWith(expect.any(String));
  expect(result.current.session).toBeNull();
  expect(actions("set")).toHaveLength(0);
});

it("目录读取期间已切走的缺失曲目可以删除，不能停止新曲目", async () => {
  const saved = state({ revision: 64, queueLength: 2, catalog: [[work.id, "gone.wav"], [work.id, b.relativePath]] });
  const { command, actions, result } = suite(saved);
  command.mockImplementation(async request => {
    if (request.op === "snapshot") return { ...saved, index: 1 };
    if (request.op === "edit") return state({ revision: request.revision, index: 0, queueLength: 1 });
    return null;
  });
  await waitFor(() => expect(result.current.session?.track).toBe(b));
  expect(actions("edit")).toMatchObject([{ baseRevision: 64, retain: [1] }]);
  expect(actions("stop")).toHaveLength(0);
});
