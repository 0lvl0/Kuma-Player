import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CardArtwork } from "../../../src/renderer/components/CardArtwork";
import { PlayerBar } from "../../../src/renderer/components/PlayerBar";
import { checkGateway, markTransientFailure, pauseStream, recentFailure, retryFailedStream, watchGateway, watchStream } from "../../../src/renderer/tauri/mediaRecovery";

const base = "http://127.0.0.1:45100/kuma/" + "a".repeat(32) + "/";
const probe = vi.fn(async () => ({ restarted: false }));
const cleanups: (() => void)[] = [];
const advance = async (ms: number) => { await act(() => vi.advanceTimersByTimeAsync(ms)); };
const state = (el: HTMLMediaElement, props: Record<string, unknown>) => {
  for (const [key, value] of Object.entries(props)) Object.defineProperty(el, key, {configurable:true,value});
};
beforeEach(() => {
  vi.useFakeTimers();
  probe.mockClear();
  vi.stubGlobal("dlsitePlayer", {isTauri:true, isMobile:true, recoverGateway:probe});
});
afterEach(() => {
  cleanup();
  cleanups.splice(0).forEach(fn => fn());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("唤醒和联网事件合并探测，自动补回失败的封面，保持已解码的图片", async () => {
  const watcher = watchGateway();
  cleanups.push(watcher.dispose);
  const { container } = render(<>
    <CardArtwork eager alt="A" url={base + "A/file.jpg"} />
    <CardArtwork eager alt="B" url={base + "B/file.jpg"} />
  </>);
  const good = container.querySelector("img")!;
  await act(async () => { fireEvent.load(good); });
  for (const ms of [700, 1800, 3000]) {
    fireEvent.error(container.querySelectorAll("img")[1]);
    await advance(ms);
  }
  expect(container.querySelectorAll("img")).toHaveLength(1);
  probe.mockClear();
  watcher.resume();
  fireEvent(document, new Event("visibilitychange"));
  watcher.resume();
  await advance(130);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(container.querySelectorAll("img")).toHaveLength(2);
  expect(container.querySelector("img")).toBe(good);
  expect(good).toHaveAttribute("data-artwork","ready");
});

it("多个失败请求复用同一个探测，离线失败不会启动无限探测", async () => {
  const watcher = watchGateway();
  cleanups.push(watcher.dispose);
  probe.mockRejectedValueOnce(new Error("端口不可用"));
  const first = checkGateway("resume");
  expect(checkGateway("failure")).toBe(first);
  expect(checkGateway("online")).toBe(first);
  await expect(first).resolves.toBeNull();
  expect(probe).toHaveBeenCalledTimes(1);
  await advance(80000);
  expect(probe).toHaveBeenCalledTimes(1);
});

function setup() {
  const el = document.createElement("audio");
  state(el, {paused:false, readyState:1});
  const reload = vi.fn(() => true);
  const fail = vi.fn();
  const dispose = watchStream(el, reload, fail);
  cleanups.push(dispose);
  return {el, reload, fail, dispose};
}

it("离线或后续唤醒使前一次探测的延迟重试失效", async () => {
  const watcher = watchGateway();
  cleanups.push(watcher.dispose);
  let fail!: (reason: Error) => void;
  probe.mockReturnValueOnce(new Promise((_,reject)=>{fail=reject;}));
  watcher.resume();
  await advance(121);
  watcher.deviceEvent("offline");
  fail(new Error("offline"));
  await advance(5000);
  expect(probe).toHaveBeenCalledTimes(1);
  watcher.resume();
  await advance(130);
  expect(probe).toHaveBeenCalledTimes(2);
});

it("只有 canplay 但解码器时钟静止时也能恢复，循环回绕会重置重试次数", async () => {
  const {el,reload,fail}=setup();
  state(el,{readyState:4, duration:10});
  el.loop=true;
  el.currentTime=9.8;
  fireEvent.canPlay(el);
  await advance(6100);
  expect(reload).toHaveBeenCalledTimes(1);
  fireEvent.playing(el);
  el.currentTime=.5;
  fireEvent.timeUpdate(el);
  fireEvent.canPlay(el);
  await advance(6100);
  expect(reload).toHaveBeenCalledTimes(2);
  expect(fail).not.toHaveBeenCalled();
});

it("重新签发的网关地址按同一首音频的摘要匹配断流通知", () => {
  const el = document.createElement("audio");
  const digest = "e".repeat(64);
  markTransientFailure(digest);
  for (const suffix of ["Ag_-".repeat(20), "xY9".repeat(42)]) {
    el.src = base + digest + "." + suffix + "/file.ogg";
    expect(recentFailure(el)).toBe(true);
    el.src = base + "9".repeat(64) + "." + suffix + "/file.ogg";
    expect(recentFailure(el)).toBe(false);
  }
});

it("卡住的播放只自动重试一次，真实时间前进之前 playing 事件不能重置次数", async () => {
  const { el, reload, fail } = setup();
  vi.spyOn(el, "pause").mockImplementation(() => {});
  await advance(13500);
  expect(reload).toHaveBeenCalledOnce();
  for (let i=0;i<3;i++) {
    fireEvent.playing(el);
    fireEvent.waiting(el);
    await advance(15500);
  }
  expect(reload).toHaveBeenCalledOnce();
  expect(fail).toHaveBeenCalledOnce();
  await checkGateway("online");
  expect(reload).toHaveBeenCalledTimes(2);
  state(el, {readyState:4});
  fireEvent.playing(el);
  el.currentTime = 2;
  fireEvent.timeUpdate(el);
  await checkGateway("resume");
  expect(reload).toHaveBeenCalledTimes(2);
  state(el, {readyState:1});
  fireEvent.waiting(el);
  await advance(13500);
  expect(reload).toHaveBeenCalledTimes(3);
});

it("检查期间暂停、换曲或解码失败时不会自动重播", async () => {
  const {el, reload, dispose} = setup();
  state(el, {paused:true});
  fireEvent.pause(el);
  probe.mockResolvedValueOnce({restarted:true});
  await checkGateway("resume");
  expect(reload).not.toHaveBeenCalled();
  state(el, {paused:false, error:{code:3}});
  fireEvent.play(el);
  await checkGateway("online");
  expect(reload).not.toHaveBeenCalled();
  expect(retryFailedStream(el)).toBe(true);
  expect(reload).toHaveBeenCalledOnce();
  state(el,{error:null});
  const pending = checkGateway("online");
  dispose();
  await pending;
  expect(reload).toHaveBeenCalledOnce();
});

it("恢复时正在拖动进度条则延后一次，手动重连能重新触发", async () => {
  const {reload} = setup();
  reload.mockReturnValueOnce(false);
  await checkGateway("online");
  await advance(14000);
  expect(reload).toHaveBeenCalledTimes(2);
  await checkGateway("manual");
  expect(reload).toHaveBeenCalledTimes(3);
});

it.each([false, true])("重建回环后恢复原进度，时长迟到不保存为零，交接后换签=%s", async renew => {
  const audioRef = createRef<HTMLAudioElement>();
  const invoke = vi.fn(async () => null);
  vi.stubGlobal("dlsitePlayer", { isTauri:true, isMobile:true, recoverGateway:probe, invoke });
  vi.spyOn(HTMLMediaElement.prototype,"pause").mockImplementation(() => {});
  const load = vi.spyOn(HTMLMediaElement.prototype,"load").mockImplementation(function(this: HTMLMediaElement) {
    state(this,{duration:NaN, readyState:0});
    this.currentTime = 0;
  });
  vi.spyOn(HTMLMediaElement.prototype,"play").mockImplementation(function(this: HTMLMediaElement) {
    state(this,{paused:false});
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  const handoff = renew ? { positionMs: 8000, autoplay: true } : null;
  const videoRef = createRef<HTMLVideoElement>();
  const view = (url: string) => <PlayerBar audioRef={audioRef} videoRef={videoRef} handoff={handoff} currentMediaUrl={url}
    currentMediaType="audio" currentFilePath="one.mp3" trackName="one" workTitle="测试"
    creator={null} coverPath={null} subtitleVisible={false} onToggleSubtitle={vi.fn()}/>;
  const { rerender } = render(view(base+"x/file.mp3"));
  await advance(0);
  const el = audioRef.current!;
  state(el,{readyState:4, duration:180});
  fireEvent.loadedMetadata(el);
  el.currentTime = 37;
  fireEvent.timeUpdate(el);
  state(el,{readyState:1});
  fireEvent.waiting(el);
  probe.mockResolvedValueOnce({restarted:true});
  await act(async () => { await checkGateway("resume"); });
  expect(audioRef.current).toBe(el);
  expect(load).toHaveBeenCalledTimes(2);
  fireEvent.loadedMetadata(el);
  await advance(5000);
  expect(invoke).not.toHaveBeenCalledWith("playback:saveState", expect.objectContaining({positionMs:0}));
  if (renew) await act(async () => rerender(view(base+"y/file.mp3")));
  state(el, {duration:180,readyState:4});
  fireEvent.durationChange(el);
  expect(el.currentTime).toBe(37);
});

it.each(["暂停", "恢复", "超时"])("网络错误自动重试时保留暂停与重连状态，等重试结束再报错 · %s", async action => {
  const audioRef = createRef<HTMLAudioElement>();
  const report = vi.fn();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function(this: HTMLMediaElement) {
    state(this,{paused:true});
    this.dispatchEvent(new Event("pause"));
  });
  const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function(this:HTMLMediaElement) {
    state(this,{paused:false});
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  const view = render(<PlayerBar audioRef={audioRef} videoRef={createRef()} onPlaybackError={report}
    currentMediaUrl={base+"a3/file.wav"} currentMediaType="audio" currentFilePath={null} trackName="one"
    workTitle="测试" creator={null} coverPath={null} subtitleVisible={false} onToggleSubtitle={vi.fn()} />);
  await advance(0);
  const el = audioRef.current!;
  state(el, { error:{code:2}, paused:true, readyState:0 });
  fireEvent.error(el);
  expect(view.getByText("正在重新连接…")).toBeVisible();
  expect(report).not.toHaveBeenCalled();
  const pause = view.getByRole("button",{name:"暂停"});
  if (action === "暂停") fireEvent.click(pause);
  await advance(1650);
  expect(load).toHaveBeenCalledTimes(action === "暂停" ? 1 : 2);
  if (action === "恢复") {
    state(el, {error:null,paused:false,readyState:4});
    fireEvent.playing(el);
    el.currentTime = 1;
    fireEvent.timeUpdate(el);
  }
  await advance(13000);
  expect(view.queryByText("正在重新连接…")).toBeNull();
  expect(report).toHaveBeenCalledTimes(action === "超时" ? 1 : 0);
});

it("只对同一网关资源的临时上游错误重试，不把其他 HTTP 错误当作可恢复的格式问题", async () => {
  const { el, reload, fail } = setup();
  vi.spyOn(el, "pause").mockImplementation(() => {});
  el.src = base + "ab12/file.wav";
  state(el, { error: { code: 4 }, readyState: 0 });
  fireEvent.error(el);
  markTransientFailure("ac34");
  await advance(3500);
  expect(reload).not.toHaveBeenCalled();
  markTransientFailure("ab12");
  await advance(1600);
  expect(reload).toHaveBeenCalledOnce();
  await advance(13000);
  expect(fail).toHaveBeenCalledOnce();
  await checkGateway("resume");
  expect(reload).toHaveBeenCalledTimes(2);
  pauseStream(el);
  await checkGateway("online");
  expect(reload).toHaveBeenCalledTimes(2);
});

it("回前台后校验解码时钟，已有缓冲但播放进度停止时只恢复一次", async () => {
  const { el, reload } = setup();
  state(el, { readyState: 4, paused: false });
  el.currentTime = 15;
  await checkGateway("resume");
  await advance(6100);
  expect(reload).toHaveBeenCalledOnce();
  await checkGateway("resume");
  await advance(13000);
  expect(reload).toHaveBeenCalledOnce();
});

it("时钟前进、手动暂停和切歌都可阻止前台超时回调", async () => {
  const { el, reload, dispose } = setup();
  state(el, { readyState: 4, paused: false });
  await checkGateway("resume");
  el.currentTime = 19;
  await advance(6500);
  await checkGateway("resume");
  state(el, { paused: true });
  fireEvent.pause(el);
  await advance(6500);
  state(el, { paused: false });
  fireEvent.play(el);
  await checkGateway("resume");
  dispose();
  await advance(6500);
  expect(reload).not.toHaveBeenCalled();
});

it("系统允许恢复且曾在播放才继续，拔掉耳机、主动暂停或换曲后不自动发声", async () => {
  const { el, dispose } = setup();
  const gateway = watchGateway();
  cleanups.push(gateway.dispose);
  state(el, { readyState: 4, paused: false });
  const pause = vi.spyOn(el, "pause").mockImplementation(() => {
    state(el, { paused: true }); fireEvent.pause(el);
  });
  const play = vi.spyOn(el, "play").mockImplementation(async () => {
    state(el, { paused: false }); fireEvent.play(el);
  });
  gateway.deviceEvent("interrupted");
  expect(pause).toHaveBeenCalledOnce();
  gateway.deviceEvent("resume-allowed");
  expect(play).toHaveBeenCalledOnce();
  for (const event of ["headphones-removed", "audio-reset", "resume-denied", "manual", "disposed"]) {
    state(el, { paused: false });
    fireEvent.play(el);
    gateway.deviceEvent("interrupted");
    if (event === "manual") pauseStream(el);
    else if (event === "disposed") dispose();
    else gateway.deviceEvent(event);
    gateway.deviceEvent("resume-allowed");
  }
  expect(play).toHaveBeenCalledOnce();
});

it("网络切换合并探测，正在播放时不重载，诊断仅发送枚举", async () => {
  const record = vi.fn(async () => {});
  window.dlsitePlayer.diagnostics = { record, list: vi.fn(), clear: vi.fn() };
  const watcher = watchGateway();
  cleanups.push(watcher.dispose);
  const { el, reload } = setup();
  state(el, { paused: false, readyState: 4 });
  watcher.deviceEvent("offline");
  fireEvent(window, new Event("offline"));
  watcher.deviceEvent("metered");
  fireEvent(window, new Event("online"));
  watcher.deviceEvent("unmetered");
  await advance(300);
  expect(record.mock.calls).toEqual([["offline"], ["online"]]);
  expect(probe).toHaveBeenCalledOnce();
  expect(reload).not.toHaveBeenCalled();
  watcher.dispose();
  watcher.deviceEvent("metered");
  await advance(5000);
  expect(probe).toHaveBeenCalledOnce();
});

it("本机服务失效时即便 WebKit 只报无法打开也可在服务重启后恢复", async () => {
  const { el, reload } = setup();
  state(el, { error: { code: 4 }, readyState: 0 });
  fireEvent.error(el);
  await checkGateway("resume");
  expect(reload).not.toHaveBeenCalled();
  probe.mockResolvedValueOnce({restarted: true});
  await checkGateway("resume");
  expect(reload).toHaveBeenCalledOnce();
});

it("跳转时上游中断，即使 WebKit 误报缓冲充足且在播放也能原地恢复", async () => {
  const { el, reload, fail } = setup();
  el.src = base + "ab34/file.wav";
  state(el, { readyState: 4, paused: false });
  el.currentTime = 187.5;
  markTransientFailure("ab34");
  fireEvent.seeked(el);
  fireEvent.playing(el);
  await advance(3600);
  expect(reload).toHaveBeenCalledOnce();
  fireEvent.playing(el);
  await advance(16000);
  expect(fail).toHaveBeenCalledOnce();
  expect(reload).toHaveBeenCalledOnce();
  await checkGateway("online");
  expect(reload).toHaveBeenCalledTimes(2);
  fireEvent.playing(el);
  el.currentTime = 189.2;
  fireEvent.timeUpdate(el);
  await advance(13000);
  expect(reload).toHaveBeenCalledTimes(2);
});

it("预缓冲失败时只要当前播放时间正常推进就不重载", async () => {
  const { el, reload } = setup();
  el.src = base + "defa/file.wav";
  state(el, { readyState: 4, paused: false });
  markTransientFailure("defa");
  el.currentTime = 4;
  fireEvent.timeUpdate(el);
  await advance(15000);
  expect(reload).not.toHaveBeenCalled();
});
