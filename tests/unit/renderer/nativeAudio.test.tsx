import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { NativeAudio, NativeAudioState, NativeRequest } from "../../../src/shared/nativeAudio";
import type { LibraryWorkSummary } from "../../../src/shared/types";
import { usePlaybackSession, type PlayableMediaItem, type PlaybackSession } from "../../../src/renderer/hooks/usePlaybackSession";
import { useNativeAudio } from "../../../src/renderer/mobile/useNativeAudio";
import { MobileMini } from "../../../src/renderer/mobile/MobileMini";
import { PlaybackDiagnostics } from "../../../src/renderer/components/PlaybackDiagnostics";
import { gatewayReady } from "../../../src/renderer/tauri/mediaRecovery";
import { audioClock } from "../../../src/renderer/mobile/audioClock";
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
function suite(snapshot?: NativeAudioState) {
  const subscribers = new Set<(e: NativeAudioState) => void>();
  const command = vi.fn<NativeAudio["command"]>(async request => request.op === "snapshot" ? snapshot ?? null : null);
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
  const first = actions("set")[0] as { revision: number };
  emit(state({ revision: first.revision }));
  act(() => result.current.start({ work: album, track: a, queue: [a, b], fromFileTree: true }));
  expect(actions("set")).toHaveLength(1);
  expect(actions("edit")).toMatchObject([{ baseRevision: first.revision, splice: { at: 1, remove: 1, insert: [] } }]);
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

it("原生播放只加载一次，时钟样本不重绘整个资料库，返回事件不会触发第二个解码器", () => {
  const { result, actions, start, emit, renders, opts }=suite();
  const revision=start();
  expect(actions("set")).toHaveLength(1);
  const queued=actions("set")[0];
  expect(queued).toMatchObject({index:0,autoplay:true,tracks:[{relativePath:a.relativePath},{relativePath:b.relativePath},{type:"video"}]});
  emit(state({revision}));
  const count=renders();
  for(let i=2;i<=101;i++)emit(state({revision,sequence:i,positionMs:i*250}));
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
  act(()=>clock.update(20));
  expect(container.querySelector(".mobile-mini-progress")).toHaveStyle({transform:"scaleX(0.5)"});
  const hidden=vi.spyOn(document,"hidden","get").mockReturnValue(true);
  act(()=>clock.update(30));
  expect(container.querySelector(".mobile-mini-progress")).toHaveStyle({transform:"scaleX(0.5)"});
  hidden.mockReturnValue(false);
  fireEvent(document,new Event("visibilitychange"));
  expect(container.querySelector(".mobile-mini-progress")).toHaveStyle({transform:"scaleX(0.75)"});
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
