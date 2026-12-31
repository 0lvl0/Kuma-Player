import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CardArtwork } from "../../../src/renderer/components/CardArtwork";
import { PlayerBar } from "../../../src/renderer/components/PlayerBar";
import { checkGateway, gatewayReady, isReconnecting, markTransientFailure, pauseStream, recentFailure, retryFailedStream, watchGateway, watchStream } from "../../../src/renderer/tauri/mediaRecovery";

const base = "http://127.0.0.1:45100/kuma/" + "a".repeat(32) + "/";
const probe = vi.fn(async () => ({ restarted: false }));
const cleanups: (() => void)[] = [];
const advance = async (ms: number) => { await act(() => vi.advanceTimersByTimeAsync(ms)); };
function deferredProbe() {
  let resolve!: (result: { restarted: boolean }) => void;
  const promise = new Promise<{ restarted: boolean }>(done => { resolve = done; });
  return { promise, resolve };
}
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

it.each(["manual", "online", "resume"] as const)("封面检查期间收到 %s，实际重置线路后才通知一次", async reason => {
  await checkGateway("resume");
  await advance(2501);
  probe.mockClear();
  const ready = vi.fn();
  window.addEventListener(gatewayReady, ready);
  cleanups.push(() => window.removeEventListener(gatewayReady, ready));
  const first = deferredProbe();
  const second = deferredProbe();
  probe.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const background = checkGateway("failure");
  expect(checkGateway(reason)).toBe(background);
  expect(checkGateway("resume")).toBe(background);
  expect(probe.mock.calls).toEqual([[false], [true]]);
  first.resolve({ restarted: true });
  await advance(10);
  expect(ready).not.toHaveBeenCalled();
  second.resolve({ restarted: false });
  await expect(background).resolves.toEqual({ restarted: true });
  expect(ready).toHaveBeenCalledOnce();
  expect(ready.mock.calls[0][0].detail).toMatchObject({ restarted: true, reason });
});

it("旧封面探测迟迟无回应时，手动重连不必等待旧回执", async () => {
  await checkGateway("resume");
  await advance(2501);
  const first = deferredProbe();
  probe.mockReturnValueOnce(first.promise);
  const background = checkGateway("failure");
  const complete = vi.fn();
  void checkGateway("manual").then(complete);
  await advance(1);
  expect(complete).toHaveBeenCalledWith({ restarted: false });
  first.resolve({ restarted: true });
  await expect(background).resolves.toEqual({ restarted: false });
});

it("封面回执未到时新播放故障立即检查，同一个故障合并，旧回执不影响恢复", async () => {
  await checkGateway("resume");
  await advance(2501);
  probe.mockClear();
  const first = deferredProbe();
  probe.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ restarted: true });
  const background = checkGateway("failure");
  const watcher = watchGateway();
  cleanups.push(watcher.dispose);
  const { load, report } = await renderNetworkError(false, 4);
  await advance(50);
  expect(probe.mock.calls).toEqual([[false], [false]]);
  expect(load).toHaveBeenCalledTimes(2);
  first.resolve({ restarted: false });
  await expect(background).resolves.toEqual({ restarted: true });
  await advance(500);
  expect(report).not.toHaveBeenCalled();
  expect(load).toHaveBeenCalledTimes(2);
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

it("联网探测尚未完成就已断网，迟到的本地成功结果不重载媒体", async () => {
  const watcher = watchGateway();
  cleanups.push(watcher.dispose);
  const {reload} = setup();
  const late = deferredProbe();
  probe.mockReturnValueOnce(late.promise);
  fireEvent(window, new Event("online"));
  await advance(130);
  watcher.deviceEvent("offline");
  late.resolve({ restarted: true });
  await advance(500);
  expect(reload).not.toHaveBeenCalled();
  fireEvent(window, new Event("online"));
  await advance(130);
  expect(reload).toHaveBeenCalledOnce();
});

it("旧探测晚于新曲加载完成，不会重载仍在起播的新曲", async () => {
  const late = deferredProbe();
  probe.mockReturnValueOnce(late.promise);
  const pending = checkGateway("online");
  const { reload } = setup();
  late.resolve({ restarted: true });
  await pending;
  expect(reload).not.toHaveBeenCalled();
});

it("旧联网探测期间切换歌曲后，用户主动要求重连仍优先", async () => {
  const late = deferredProbe();
  probe.mockReturnValueOnce(late.promise);
  const pending = checkGateway("online");
  const { reload } = setup();
  expect(checkGateway("manual")).toBe(pending);
  late.resolve({ restarted: false });
  await pending;
  expect(reload).toHaveBeenCalledOnce();
  expect(probe).toHaveBeenCalledOnce();
});

it.each(["合并", "重试"])("联网探测在%s等待期间已切到新曲，不会重载新曲", async stage => {
  const watcher = watchGateway();
  cleanups.push(watcher.dispose);
  if (stage === "重试") probe.mockRejectedValueOnce(new Error("offline"));
  fireEvent(window, new Event("online"));
  await advance(stage === "合并" ? 30 : 200);
  const { reload } = setup();
  await advance(1800);
  expect(probe).toHaveBeenCalledTimes(stage === "合并" ? 1 : 2);
  expect(reload).not.toHaveBeenCalled();
});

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

it("延后恢复时不重复探测，长时间无法接管后结束等待并保留用户重试", async () => {
  const { el, reload, fail } = setup();
  reload.mockReturnValue(false);
  await checkGateway("online");
  await advance(15000);
  expect(probe).toHaveBeenCalledOnce();
  expect(fail).toHaveBeenCalledOnce();
  const count = reload.mock.calls.length;
  await advance(60000);
  expect(reload).toHaveBeenCalledTimes(count);
  reload.mockReturnValue(true);
  expect(retryFailedStream(el)).toBe(true);
  expect(reload).toHaveBeenCalledTimes(count + 1);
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

async function renderNetworkError(started = false, code = 2, workId?: string) {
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
  const view = render(<PlayerBar workId={workId} audioRef={audioRef} videoRef={createRef()} onPlaybackError={report}
    currentMediaUrl={base+"a3/file.wav"} currentMediaType="audio" currentFilePath={null} trackName="one"
    workTitle="测试" creator={null} coverPath={null} subtitleVisible={false} onToggleSubtitle={vi.fn()} />);
  await advance(0);
  const el = audioRef.current!;
  if (started) {
    state(el, {readyState:4, duration:180});
    fireEvent.playing(el);
  }
  state(el, { error:{code}, paused:true, readyState:0 });
  fireEvent.error(el);
  fireEvent.pause(el);
  expect(view.getByText("正在重新连接…")).toBeVisible();
  expect(report).not.toHaveBeenCalled();
  return { view, el, load, report };
}

it("正在读取离线副本时更换网络不重载，回环确实重建后可恢复", async () => {
  const { load, report } = await renderNetworkError(true, 2, "local:offline:album");
  await act(async () => { await checkGateway("online"); });
  expect(load).toHaveBeenCalledOnce();
  probe.mockResolvedValueOnce({ restarted: true });
  await act(async () => { await checkGateway("online"); });
  expect(load).toHaveBeenCalledTimes(2);
  expect(report).not.toHaveBeenCalled();
});

it.each(["win32", "darwin", "ios", "android"])("%s 播放失败不受刚才的封面探测限速，慢修复期间不误报格式错误", async platform => {
  vi.stubGlobal("dlsitePlayer", { isTauri: true, platform, isMobile: platform === "ios" || platform === "android", recoverGateway: probe });
  await checkGateway("resume");
  await advance(2501);
  probe.mockClear();
  const watcher = watchGateway();
  cleanups.push(watcher.dispose);
  const cover = document.createElement("img");
  document.body.append(cover);
  cover.src = base + "b2/file.jpg";
  fireEvent.error(cover);
  fireEvent.error(cover);
  cover.remove();
  await advance(500);
  expect(probe).toHaveBeenCalledOnce();
  const pending = deferredProbe();
  probe.mockReturnValueOnce(pending.promise);
  const { el, load, report } = await renderNetworkError(false, 4);
  await advance(840);
  expect(probe).toHaveBeenCalledTimes(2);
  expect(report).not.toHaveBeenCalled();
  expect(isReconnecting(el)).toBe(true);
  pending.resolve({ restarted: true });
  await advance(1);
  expect(load).toHaveBeenCalledTimes(2);
  expect(report).not.toHaveBeenCalled();
  // Even if a failing host restarts again, don't spin on the same track.
  probe.mockResolvedValueOnce({ restarted: true });
  fireEvent.error(el);
  await advance(18000);
  expect(load).toHaveBeenCalledTimes(2);
  expect(report).toHaveBeenCalledOnce();
});

it.each(["暂停", "无响应", "不支持"])("确认来源失败期间可暂停，探测有界并区分故障 · %s", async action => {
  const pending = deferredProbe();
  probe.mockReturnValueOnce(pending.promise);
  const { el, view, load, report } = await renderNetworkError(false, 4);
  if (action === "暂停") fireEvent.click(view.getByRole("button", { name: "暂停" }));
  await advance(550);
  expect(report).not.toHaveBeenCalled();
  if (action !== "无响应") pending.resolve({ restarted: action === "暂停" });
  await advance(6000);
  expect(isReconnecting(el)).toBe(false);
  expect(load).toHaveBeenCalledOnce();
  if (action === "暂停") expect(report).not.toHaveBeenCalled();
  else {
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(expect.stringContaining(action === "无响应" ? "连接未恢复" : "格式不受支持"));
  }
});

it.each(["暂停", "恢复", "超时"])("网络错误自动重试时保留暂停与重连状态，等重试结束再报错 · %s", async action => {
  const { view, el, load, report } = await renderNetworkError();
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

it.each(["禁止恢复", "允许恢复", "用户暂停", "尚未起播"])("系统中断立即退出重连，未自动恢复时点一次播放即可重试 · %s", async action => {
  const watcher = watchGateway();
  cleanups.push(watcher.dispose);
  const { view, el, load, report } = await renderNetworkError(action !== "尚未起播");
  load.mockImplementation(() => state(el, {error:null, readyState:0, paused:true}));
  await advance(300);
  act(() => watcher.deviceEvent("interrupted"));
  expect(isReconnecting(el)).toBe(false);
  expect(view.queryByText("正在重新连接…")).toBeNull();
  // WebKit may deliver queued events after the interruption has paused the element.
  fireEvent.play(el);
  expect(view.getByRole("button", {name:"播放"})).toBeVisible();
  fireEvent.playing(el);
  await advance(3000);
  expect(load).toHaveBeenCalledOnce();
  if (action === "用户暂停") act(() => pauseStream(el));
  act(() => watcher.deviceEvent(action === "禁止恢复" ? "resume-denied" : "resume-allowed"));
  if (action !== "允许恢复") {
    watcher.resume();
    await advance(60000);
    expect(load).toHaveBeenCalledOnce();
    expect(el.paused).toBe(true);
    fireEvent.click(view.getByRole("button", {name:"播放"}));
  }
  await advance(0);
  expect(load).toHaveBeenCalledTimes(2);
  expect(el.paused).toBe(false);
  state(el, {readyState:4});
  fireEvent.playing(el);
  el.currentTime = 1;
  fireEvent.timeUpdate(el);
  await advance(13000);
  expect(isReconnecting(el)).toBe(false);
  expect(report).not.toHaveBeenCalled();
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
