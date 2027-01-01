import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { LibraryMediaItem } from "../../../src/shared/types";
import { usePlaybackSubtitles } from "../../../src/renderer/hooks/usePlaybackSubtitles";
import {
  clearLocalSubtitles, clearRemoteSubtitles, clearSourceSubtitles, readSubtitle, trimSubtitleCache,
} from "../../../src/renderer/hooks/remoteSubtitles";
import type { LibraryWorkSummary } from "../../../src/shared/types";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("../../../src/renderer/api/client", () => ({ api: { invoke } }));

afterEach(() => {
  cleanup();
  clearRemoteSubtitles();
  clearLocalSubtitles();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const remoteId = "kikoeru:root-1:17";
const remoteFile = (name: string, version = 1) => {
  const path = `https://example.test/sub/${name}.lrc?v=${version}`;
  return { id: name, path, relativePath: name + ".lrc", url: path };
};
const remoteTrack = (name: string): LibraryMediaItem => ({
  id: name, type: "audio", path: name, relativePath: name + ".mp3", url: name,
  matchedSubtitle: remoteFile(name),
});
const cue = (sourceText: string, startMs = 0) => ({ sourceText, startMs, endMs: startMs + 100 });

it("在线 A → B → A 和重复点选合并正在读取的字幕，重用排序结果", async () => {
  let done!: (data: unknown) => void;
  invoke.mockReset().mockReturnValueOnce(new Promise(resolve => { done = resolve; })).mockResolvedValue([cue("B")]);
  const { result, rerender } = renderHook((name: string) =>
    usePlaybackSubtitles(remoteId, remoteTrack(name), remoteId), { initialProps: "A" });
  act(() => {
    void result.current.selectForDetail(remoteFile("A"));
    void result.current.select(remoteFile("A"));
  });
  expect(invoke).toHaveBeenCalledTimes(1);
  await act(async () => done([cue("后", 200), cue("前")]));
  const ordered = result.current.cues;
  expect(ordered.map(row => row.sourceText)).toEqual(["前", "后"]);
  await act(async () => rerender("B"));
  expect(result.current.cues[0].sourceText).toBe("B");
  await act(async () => rerender("A"));
  expect(result.current.cues).toBe(ordered);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("文件刷新仅清本作品，换签、切换来源和清除账号缓存均重新读取", async () => {
  const other = "kikoeru:root-2:17";
  invoke.mockReset().mockResolvedValue([cue("歌词")]);
  await readSubtitle(remoteId, remoteFile("A")).request;
  await readSubtitle(remoteId, remoteFile("A", 2)).request;
  await readSubtitle(other, remoteFile("A")).request;
  expect(invoke).toHaveBeenCalledTimes(3);
  clearRemoteSubtitles(remoteId);
  await readSubtitle(remoteId, remoteFile("A")).request;
  await readSubtitle(other, remoteFile("A")).request;
  expect(invoke).toHaveBeenCalledTimes(4);
  clearRemoteSubtitles();
  await readSubtitle(other, remoteFile("A")).request;
  expect(invoke).toHaveBeenCalledTimes(5);
});

it("清除前预选的字幕不在新账号播放，旧请求返回也不能覆盖新结果", async () => {
  let finish!: (data: unknown) => void;
  invoke.mockReset().mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue([cue("新")]);
  const { result, rerender } = renderHook((id: string) => usePlaybackSubtitles(id,
    id === remoteId ? remoteTrack("A") : null, remoteId), { initialProps: "local:12" });
  act(() => { void result.current.selectForDetail(remoteFile("A")); });
  act(() => clearRemoteSubtitles());
  await act(async () => rerender(remoteId));
  await act(async () => finish([cue("旧")]));
  await act(async () => result.current.select(remoteFile("A")));
  expect(result.current.cues[0].sourceText).toBe("新");
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("播放时重新核对预选字幕地址，换签后只用新清单的地址", async () => {
  invoke.mockReset().mockResolvedValueOnce([cue("旧")]).mockResolvedValue([cue("新")]);
  const work = { id: remoteId, sourceType: "kikoeru", mediaFiles: [remoteTrack("A")],
    subtitleFiles: [remoteFile("B", 2)] } as LibraryWorkSummary;
  const { result, rerender } = renderHook((playing: boolean) => usePlaybackSubtitles(
    playing ? remoteId : undefined, playing ? work.mediaFiles[0] : null, remoteId, playing ? work : null,
  ), { initialProps: false });
  await act(async () => result.current.selectForDetail(remoteFile("B", 1)));
  await act(async () => rerender(true));
  expect(result.current.cues[0].sourceText).toBe("新");
  expect(invoke).toHaveBeenLastCalledWith("subtitle:parse", { path: remoteFile("B", 2).url });
});

it("失败、非字幕结果和无法核验版本的本地文件都不缓存", async () => {
  invoke.mockReset().mockRejectedValueOnce(new Error("离线")).mockResolvedValueOnce(null).mockResolvedValue([cue("成功")]);
  const read = () => readSubtitle(remoteId, remoteFile("A")).request;
  await expect(read()).rejects.toThrow("离线");
  await expect(read()).rejects.toThrow("字幕文件无法读取");
  await expect(read()).resolves.toEqual([cue("成功")]);
  const local = { path: "/sub/A.lrc", relativePath: "A.lrc", url: "file" };
  await readSubtitle("local:12", local).request;
  await readSubtitle("local:12", local).request;
  expect(invoke).toHaveBeenCalledTimes(5);
});

it("旧桥接的本地预选完成后文件改动，开始播放时仍重新核实", async () => {
  const subtitle = { path: "/sub/A.lrc", relativePath: "A.lrc", url: "file" };
  const track = { ...remoteTrack("A"), matchedSubtitle: subtitle };
  invoke.mockReset().mockResolvedValueOnce([cue("旧")]).mockResolvedValue([cue("已更新")]);
  const { result, rerender } = renderHook((started: boolean) => usePlaybackSubtitles(
    started ? "local:1" : undefined, started ? track : null, "local:1",
  ), { initialProps: false });
  await act(async () => result.current.selectForDetail(subtitle));
  await act(async () => rerender(true));
  expect(result.current.cues[0].sourceText).toBe("已更新");
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("字幕按访问顺序、有效期和字节预算回收", async () => {
  invoke.mockReset().mockResolvedValue([cue("小")]);
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  const open = (n: number) => readSubtitle(remoteId, remoteFile(String(n))).request;
  for (let i = 0; i < 32; i++) await open(i);
  await open(0); await open(32); await open(0); await open(1);
  expect(invoke).toHaveBeenCalledTimes(34);
  now.mockReturnValue(601_000);
  await open(0);
  expect(invoke).toHaveBeenCalledTimes(35);
  invoke.mockResolvedValueOnce([cue("大".repeat(2 * 1024 * 1024))]);
  await open(33); await open(33);
  expect(invoke).toHaveBeenCalledTimes(37);
});

it("按音轨和字幕文件分别校准，记住防剧透，换签和重开后不保存签名链接", async () => {
  const cues = [{ startMs: 1000, endMs: 2500, sourceText: "こんにちは", translatedText: "你好" }];
  invoke.mockReset().mockResolvedValue(cues);
  const album = (version: number) => {
    const subtitleFiles = ["A", "B"].map(id => ({
      id, path: `https://audio/sub/${id}?token=${version}`, relativePath: `${id}.srt`, url: "file",
    }));
    const mediaFiles = [0, 1].map(n => ({
      id: "same", type: "audio", relativePath: "a.wav", url: "file",
      path: `https://audio/${n}?token=${version}`, matchedSubtitle: subtitleFiles[0],
    }));
    return { id: "kikoeru:root-2:1", sourceType: "kikoeru", mediaFiles, subtitleFiles } as LibraryWorkSummary;
  };
  function mount(version: number) {
    return renderHook(({ work, n }) => usePlaybackSubtitles(work.id, work.mediaFiles[n], work.id, work),
      { initialProps: { work: album(version), n: 0 } });
  }
  const { result, rerender, unmount } = mount(1);
  await waitFor(() => expect(result.current.path).toBeTruthy());
  expect(result.current.timing.hideFuture).toBe(false);
  act(() => {
    result.current.timing.setDelayMs(-500);
    result.current.timing.setHideFuture(true);
  });
  expect(result.current.timing.delayMs).toBe(-500);
  expect(result.current.cues).toEqual(cues);
  await act(async () => result.current.select(album(1).subtitleFiles[1]));
  expect(result.current.timing.delayMs).toBe(0);
  act(() => result.current.timing.setDelayMs(500));
  rerender({ work: album(2), n: 0 });
  expect(result.current.timing.delayMs).toBe(500);
  expect(invoke).toHaveBeenCalledTimes(2);
  rerender({ work: album(2), n: 1 });
  await waitFor(() => expect(result.current.path).toBeTruthy());
  expect(result.current.timing.delayMs).toBe(0);
  expect(result.current.timing.hideFuture).toBe(true);
  unmount();
  const fresh = mount(3);
  await waitFor(() => expect(fresh.result.current.timing.delayMs).toBe(-500));
  expect(fresh.result.current.timing.hideFuture).toBe(true);
  expect(JSON.stringify(localStorage)).not.toContain("token=");
  act(() => fresh.result.current.timing.setDelayMs(0));
  await act(async () => fresh.result.current.select(album(3).subtitleFiles[0]));
  expect(fresh.result.current.timing.delayMs).toBe(0);
});

it("偏移限制在正负 30 秒，存储不可写时仍可在本次播放调整", async () => {
  invoke.mockReset().mockResolvedValue([cue("校准")]);
  const media: LibraryMediaItem = { type: "audio", path: "/music/a.wav", relativePath: "a.wav", url: "file",
    matchedSubtitle: { path: "/music/a.srt", relativePath: "a.srt", url: "file" } };
  const { result } = renderHook(() => usePlaybackSubtitles("A", media, "A"));
  await waitFor(() => expect(result.current.path).toBeTruthy());
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("unavailable"); });
  act(() => result.current.timing.setDelayMs(-31000));
  expect(result.current.timing.delayMs).toBe(-30000);
  expect(result.current.timing.saved).toBe(false);
  act(() => result.current.timing.setDelayMs(31000));
  expect(result.current.timing.delayMs).toBe(30000);
  act(() => result.current.timing.setHideFuture(true));
  expect(result.current.timing.hideFuture).toBe(true);
});

it("同一音轨换签后保留手选字幕并更新选中路径，真正切换重复项才重置", async () => {
  invoke.mockReset().mockResolvedValue([{startMs:0,endMs:10,sourceText:"手选"}]);
  const album = (v:number) => ({
    id:"kikoeru:root-2:1",sourceType:"kikoeru",
    mediaFiles:[0,1].map(n=>({id:"same",type:"audio",relativePath:"a.wav",url:"file",path:"https://audio/"+n+"?v="+v})),
    subtitleFiles:[{id:"sub",path:"https://audio/sub?v="+v,url:"https://audio/sub?v="+v,relativePath:"sub.srt"}],
  }) as LibraryWorkSummary;
  const {result,rerender}=renderHook(({work,n})=>usePlaybackSubtitles(work.id,work.mediaFiles[n],work.id,work),
    {initialProps:{work:album(1),n:0}});
  await act(async()=>result.current.select(album(1).subtitleFiles[0]));
  rerender({work:album(2),n:0});
  expect(result.current.path).toBe("https://audio/sub?v=2");
  expect(result.current.cues[0].sourceText).toBe("手选");
  expect(invoke).toHaveBeenCalledTimes(1);
  rerender({work:album(2),n:1});
  expect(result.current.path).toBeNull();
});

it("预选 B 的字幕不干扰 A，B 切换音轨后也不沿用预选或迟到的请求", async () => {
  const sub = (name: string) => ({ path: name, relativePath: name, url: name });
  const track = (path: string): LibraryMediaItem => ({ type: "audio", path, relativePath: path, url: path });
  const cue = (text: string) => [{ startMs: 0, endMs: 5000, sourceText: text }];
  invoke.mockImplementation(async (_channel, { path }) => cue(path));
  const { result, rerender } = renderHook(({ id, media }) => usePlaybackSubtitles(id, media, "B"), {
    initialProps: { id: "A", media: { ...track("A1"), matchedSubtitle: sub("A.srt") } as LibraryMediaItem },
  });
  await waitFor(() => expect(result.current.path).toBe("A.srt"));
  await act(async () => result.current.selectForDetail(sub("B.srt")));
  expect(result.current.cues).toEqual(cue("A.srt"));
  rerender({ id: "B", media: track("B1") });
  await waitFor(() => expect(result.current.path).toBe("B.srt"));
  let finish!: (value: unknown) => void;
  invoke.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  act(() => { void result.current.select(sub("slow.srt")); });
  rerender({ id: "B", media: { ...track("B2"), matchedSubtitle: sub("B2.srt") } });
  await act(async () => finish(cue("slow.srt")));
  expect(result.current.cues).toEqual(cue("B2.srt"));
});

function onlineAlbum(version = 1, manual = true) {
  const mediaFiles = ["A", "B"].map(remoteTrack);
  const subtitleFiles = mediaFiles.map(item => item.matchedSubtitle!);
  if (manual) subtitleFiles.push(remoteFile("手选", version));
  return { id: remoteId, sourceType: "kikoeru", mediaFiles, subtitleFiles } as LibraryWorkSummary;
}

function play(album = onlineAlbum()) {
  return renderHook(({ work, index }) => usePlaybackSubtitles(work.id, work.mediaFiles[index], work.id, work),
    { initialProps: { work: album, index: 0 } });
}

function offlineAlbum(downloaded: boolean) {
  const file = (relativePath: string) => ({ relativePath, path: "/offline/" + relativePath, url: "file" });
  const matchedSubtitle = downloaded ? file("A.lrc") : null;
  return {
    id: "local:offline:album", sourceType: "local",
    mediaFiles: [{ ...file("A.mp3"), type: "audio", matchedSubtitle }],
    subtitleFiles: [file("manual.srt"), ...(matchedSubtitle ? [matchedSubtitle] : [])],
  } as LibraryWorkSummary;
}

it("忽略损坏、无显示时长及不可见的行，保留合法重叠和译文，不缓存无效结果", async () => {
  const invalid = [
    null, {}, { ...cue("零时长"), endMs: 0 }, { ...cue("倒序", 200), endMs: 100 },
    { ...cue("无时间"), startMs: NaN }, { ...cue("无结束"), endMs: Infinity },
    cue(" \t\n\u200b\ufeff"), { ...cue(""), translatedText: "被覆盖", editedText: "" },
  ];
  const valid = [
    { ...cue(""), translatedText: "译文" }, { ...cue("", 10), editedText: "修订" }, cue("♪", 20),
  ];
  invoke.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce(invalid)
    .mockResolvedValueOnce([...invalid, ...valid.slice().reverse()]);
  const read = () => readSubtitle(remoteId, remoteFile("A")).request;
  await expect(read()).rejects.toThrow("没有可显示的台词");
  await expect(read()).rejects.toThrow("没有可显示的台词");
  await expect(read()).resolves.toEqual(valid);
  await expect(read()).resolves.toEqual(valid);
  expect(invoke).toHaveBeenCalledTimes(3);
});

it("空字幕不能顶掉手选和校准，重试修复后的文件才生效，本地权限丢失仍清除", async () => {
  vi.stubGlobal("dlsitePlayer", { isTauri: true });
  const work = offlineAlbum(true);
  const [manual, automatic] = work.subtitleFiles;
  invoke.mockReset().mockResolvedValueOnce({ revision: "1", cues: [cue("自动")] })
    .mockResolvedValueOnce({ revision: "2", cues: [cue("手选")] })
    .mockResolvedValueOnce({ revision: "3", cues: [] })
    .mockResolvedValueOnce({ revision: "4", cues: [cue("修复")] })
    .mockRejectedValueOnce(new Error("字幕中没有可显示的台词，请检查时间轴和内容。"))
    .mockRejectedValueOnce(new Error("此字幕不在当前资料库中。"));
  const { result } = play(work);
  await waitFor(() => expect(result.current.path).toBe(automatic.path));
  await act(async () => result.current.select(manual));
  act(() => result.current.timing.setDelayMs(-500));
  const original = result.current.cues;
  await act(async () => result.current.selectForDetail(automatic));
  expect(result.current.detailSelection).toMatchObject({ path: manual.path, failed: { path: automatic.path } });
  expect(result.current.error).toContain("没有可显示的台词");
  expect(result.current.cues).toBe(original);
  expect(result.current.timing.delayMs).toBe(-500);
  await act(async () => result.current.selection?.retry?.());
  expect(result.current.path).toBe(automatic.path);
  expect(result.current.cues).toEqual([cue("修复")]);
  expect(invoke).toHaveBeenLastCalledWith("subtitle:parse", { path: automatic.path, localRevision: "" });
  await act(async () => result.current.select(automatic));
  expect(result.current.cues).toEqual([cue("修复")]);
  await act(async () => result.current.select(automatic));
  expect(result.current.cues).toHaveLength(0);
});

it("播放前改选空字幕仍沿用上一次预选，播放时复用时间轴", async () => {
  const work = onlineAlbum();
  invoke.mockReset().mockResolvedValueOnce([cue("手选")]).mockResolvedValueOnce([]);
  const { result, rerender } = renderHook((playing: boolean) => usePlaybackSubtitles(
    playing ? work.id : undefined, playing ? work.mediaFiles[0] : null, work.id, playing ? work : null,
  ), { initialProps: false });
  await act(async () => result.current.selectForDetail(remoteFile("手选")));
  await act(async () => result.current.selectForDetail(remoteFile("B")));
  expect(result.current.feedback).toContain("没有可显示的台词");
  expect(result.current.detailSelection).toMatchObject({ path: remoteFile("手选").path, failed: { path: remoteFile("B").path } });
  await act(async () => rerender(true));
  expect(result.current.path).toBe(remoteFile("手选").path);
  expect(result.current.cues).toEqual([cue("手选")]);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it.each(["开始播放", "切轨回来", "主动改选"])("空字幕在%s后才返回，恢复已确认手选但不抢新操作", async scenario => {
  const work = onlineAlbum();
  let finish!: (value: unknown) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  invoke.mockReset().mockImplementation(async (_channel, { path }) =>
    path === remoteFile("B").url ? pending : [cue(path)]);
  const { result, rerender } = renderHook((index: number) => usePlaybackSubtitles(
    index < 0 ? undefined : work.id, work.mediaFiles[index] ?? null, work.id, index < 0 ? null : work,
  ), { initialProps: -1 });
  await act(async () => result.current.selectForDetail(remoteFile("手选")));
  if (scenario === "切轨回来") {
    await act(async () => rerender(0));
    act(() => result.current.timing.setDelayMs(500));
  }
  act(() => { void result.current.selectForDetail(remoteFile("B")); });
  if (scenario === "切轨回来") await act(async () => rerender(1));
  await act(async () => rerender(0));
  expect(result.current.selection?.pendingPath).toBe(remoteFile("B").path);
  if (scenario === "主动改选") await act(async () => result.current.select(remoteFile("A")));
  await act(async () => finish([]));
  if (scenario === "主动改选") {
    expect(result.current.path).toBe(remoteFile("A").path);
    expect(result.current.error).toBeNull();
  } else {
    expect(result.current.detailSelection).toMatchObject({ path: remoteFile("手选").path, failed: { path: remoteFile("B").path } });
    expect(result.current.timing.delayMs).toBe(scenario === "切轨回来" ? 500 : 0);
    expect(result.current.error).toContain("没有可显示的台词");
    expect(invoke).toHaveBeenCalledTimes(2);
  }
});

it("预选空文件返回较晚，恢复自动匹配，后续仍跟随自动匹配变化", async () => {
  const work = onlineAlbum();
  let finish!: (value: unknown) => void;
  invoke.mockReset().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockImplementation(async (_channel, { path }) => [cue(path)]);
  const { result, rerender } = renderHook((index: number) => usePlaybackSubtitles(
    index < 0 ? undefined : work.id, work.mediaFiles[index] ?? null, work.id, index < 0 ? null : work,
  ), { initialProps: -1 });
  act(() => { void result.current.selectForDetail(remoteFile("手选")); });
  await act(async () => rerender(0));
  expect(invoke).toHaveBeenCalledTimes(1);
  await act(async () => finish([]));
  expect(result.current.path).toBe(remoteFile("A").path);
  expect(result.current.selection?.error).toContain("没有可显示的台词");
  await act(async () => rerender(1));
  work.mediaFiles[0].matchedSubtitle = remoteFile("B");
  await act(async () => rerender(0));
  expect(result.current.path).toBe(remoteFile("B").path);
  expect(invoke).toHaveBeenCalledTimes(3);
});

it("离线音轨播放中补下同名字幕，目录更新后直接读取一次并结束等待", async () => {
  vi.stubGlobal("dlsitePlayer", { isTauri: true });
  invoke.mockReset().mockResolvedValue({ revision: "1", cues: [cue("新字幕")] });
  const work = offlineAlbum(false);
  const { result, rerender } = play(work);
  act(() => clearLocalSubtitles(work.id));
  expect(invoke).not.toHaveBeenCalled();
  await act(async () => rerender({ work: offlineAlbum(true), index: 0 }));
  expect(result.current.cues).toEqual([cue("新字幕")]);
  expect(result.current.path).toBe("/offline/A.lrc");
  expect(result.current.selection).toBeUndefined();
  await act(async () => rerender({ work: offlineAlbum(true), index: 0 }));
  expect(invoke).toHaveBeenCalledExactlyOnceWith("subtitle:parse", { path: "/offline/A.lrc", localRevision: "" });
});

it("补下同名字幕不打断正在读取或已经选用的手选字幕", async () => {
  let finish!: (data: unknown) => void;
  invoke.mockReset().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const work = offlineAlbum(false);
  const { result, rerender } = play(work);
  act(() => { void result.current.select(work.subtitleFiles[0]); });
  rerender({ work: offlineAlbum(true), index: 0 });
  expect(result.current.selection?.pendingPath).toBe("/offline/manual.srt");
  await act(async () => finish([cue("手选")]));
  rerender({ work, index: 0 });
  rerender({ work: offlineAlbum(true), index: 0 });
  expect(result.current.cues).toEqual([cue("手选")]);
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("补下的字幕解析失败后，重复更新目录不自动重试", async () => {
  invoke.mockReset().mockRejectedValueOnce(new Error("解析失败")).mockResolvedValue([cue("重试成功")]);
  const { result, rerender } = play(offlineAlbum(false));
  await act(async () => rerender({ work: offlineAlbum(true), index: 0 }));
  await act(async () => rerender({ work: offlineAlbum(true), index: 0 }));
  expect(result.current.selection?.error).toBe("解析失败");
  expect(invoke).toHaveBeenCalledTimes(1);
  await act(async () => result.current.selection?.retry?.());
  expect(result.current.cues).toEqual([cue("重试成功")]);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("撤销来源 1 只清它的正文、手选、预选和未完成请求，不波及来源 10", async () => {
  const first = onlineAlbum();
  const other = { ...onlineAlbum(), id: "kikoeru:root-10:17" };
  invoke.mockReset().mockImplementation(async (_channel, { path }) => [cue(path)]);
  const player = play(first);
  const sibling = play(other);
  const beforePlay = renderHook(() => usePlaybackSubtitles(undefined, null, first.id));
  const otherBeforePlay = renderHook(() => usePlaybackSubtitles(undefined, null, other.id));
  await act(async () => {
    await player.result.current.select(remoteFile("手选"));
    await sibling.result.current.select(remoteFile("手选"));
    await beforePlay.result.current.selectForDetail(remoteFile("手选"));
    await otherBeforePlay.result.current.selectForDetail(remoteFile("手选"));
  });
  const retained = sibling.result.current.cues;
  expect(invoke).toHaveBeenCalledTimes(4);
  let done!: (data: unknown) => void;
  const pending = new Promise(resolve => { done = resolve; });
  invoke.mockReturnValueOnce(pending).mockReturnValueOnce(pending);
  act(() => { void player.result.current.select(remoteFile("B")); });
  const revoked = readSubtitle(first.id, remoteFile("B"));
  const permitted = readSubtitle(other.id, remoteFile("B"));
  act(() => clearSourceSubtitles(1));
  expect(revoked.invalidated).toBe(true);
  expect(permitted.invalidated).toBeFalsy();
  expect(beforePlay.result.current.feedback).toBeNull();
  expect(otherBeforePlay.result.current.feedback).toContain("手选.lrc");
  expect(player.result.current.cues).toHaveLength(0);
  expect(player.result.current.selection).toBeUndefined();
  expect(sibling.result.current.cues).toBe(retained);
  await act(async () => done([cue("较晚完成")]));
  expect(player.result.current.cues).toHaveLength(0);
  await act(async () => player.rerender({ work: { ...first }, index: 0 }));
  expect(player.result.current.path).toBe(remoteFile("A").path);
  await act(async () => sibling.rerender({ work: other, index: 1 }));
  expect(sibling.result.current.cues[0].sourceText).toBe("较晚完成");
  await act(async () => sibling.rerender({ work: other, index: 0 }));
  expect(sibling.result.current.cues).toBe(retained);
  expect(invoke).toHaveBeenCalledTimes(7);
});

it("A 手选后切 B 再回 A 复用原时间轴，内存回收只丢正文，重新核对换签后的地址", async () => {
  const work = onlineAlbum();
  invoke.mockReset().mockImplementation(async (_channel, { path }) => [cue(path)]);
  const { result, rerender } = play(work);
  await waitFor(() => expect(result.current.path).toBe(remoteFile("A").path));
  await act(async () => result.current.selectForDetail(remoteFile("手选")));
  const chosen = result.current.cues;
  act(() => result.current.timing.setDelayMs(500));
  await act(async () => rerender({ work, index: 1 }));
  expect(result.current.path).toBe(remoteFile("B").path);
  await act(async () => rerender({ work, index: 0 }));
  expect(result.current.cues).toBe(chosen);
  expect(result.current.timing.delayMs).toBe(500);
  expect(invoke).toHaveBeenCalledTimes(3);
  act(() => trimSubtitleCache());
  expect(result.current.cues).toBe(chosen);
  await act(async () => rerender({ work, index: 1 }));
  await act(async () => rerender({ work: onlineAlbum(2), index: 0 }));
  expect(result.current.path).toBe(remoteFile("手选", 2).path);
  expect(result.current.cues[0].sourceText).toBe(remoteFile("手选", 2).url);
  expect(result.current.timing.delayMs).toBe(500);
  expect(invoke).toHaveBeenCalledTimes(5);
  expect(JSON.stringify(localStorage)).not.toContain("https://");
});

it("手选慢读取时来回切轨合并同一请求，低内存不会把成功读取变成错误", async () => {
  const work = onlineAlbum();
  invoke.mockReset().mockResolvedValue([cue("自动")]);
  const { result, rerender } = play(work);
  await waitFor(() => expect(result.current.path).toBe(remoteFile("A").path));
  let finish!: (data: unknown) => void;
  invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  act(() => { void result.current.select(remoteFile("手选")); });
  expect(result.current.selection?.pendingPath).toBe(remoteFile("手选").path);
  expect(result.current.cues[0].sourceText).toBe("自动");
  await act(async () => rerender({ work, index: 1 }));
  act(() => trimSubtitleCache());
  await act(async () => rerender({ work, index: 0 }));
  expect(result.current.selection?.pendingPath).toBe(remoteFile("手选").path);
  expect(invoke).toHaveBeenCalledTimes(3);
  await act(async () => finish([cue("手选")]));
  expect(result.current.cues[0].sourceText).toBe("手选");
  expect(result.current.selection).toBeUndefined();
});

async function resumePendingSwitch() {
  const work = onlineAlbum();
  work.mediaFiles[1].matchedSubtitle = null;
  invoke.mockReset().mockImplementation(async (_channel, { path }) => [cue(path)]);
  const { result, rerender } = play(work);
  await act(async () => result.current.select(remoteFile("手选")));
  act(() => result.current.timing.setDelayMs(500));
  const previous = result.current.cues;
  let reject!: (reason: Error) => void;
  const pending = new Promise((_resolve, fail) => { reject = fail; });
  invoke.mockReturnValueOnce(pending);
  act(() => { void result.current.select(remoteFile("B")); });
  await act(async () => rerender({ work, index: 1 }));
  await act(async () => rerender({ work, index: 0 }));
  return { result, rerender, work, previous, pending, fail: () => act(async () => reject(new Error("网络连接失败。"))) };
}

it.each(["原地址", "切回后换签", "切回后文件被移除"])("手选字幕加载中切走又切回，失败时恢复原字幕和校准（%s）", async scenario => {
  const { result, rerender, work, previous, pending, fail } = await resumePendingSwitch();
  const removed = scenario === "切回后文件被移除";
  const target = remoteFile("B", scenario === "切回后换签" ? 2 : 1);
  if (scenario !== "原地址") {
    if (!removed) invoke.mockReturnValueOnce(pending);
    const subtitleFiles = [remoteFile("A"), remoteFile("手选"), ...(removed ? [] : [target])];
    await act(async () => rerender({ work: { ...work, subtitleFiles }, index: 0 }));
  }
  await fail();
  expect(result.current.path).toBe(remoteFile("手选").path);
  expect(result.current.cues).toBe(previous);
  expect(result.current.timing.delayMs).toBe(500);
  if (removed) {
    expect(result.current.selection?.error).toContain("不在当前文件列表");
    expect(result.current.selection?.retry).toBeUndefined();
  } else {
    expect(result.current.selection?.error).toBe("网络连接失败。");
    expect(result.current.detailSelection?.failed?.path).toBe(target.path);
    await act(async () => result.current.selection?.retry?.());
    expect(result.current.path).toBe(target.path);
    expect(result.current.selection).toBeUndefined();
  }
});

it.each([true, false])("回退前重新核对旧字幕，不能用上次的地址或已移除的文件，仍在清单 %s", async available => {
  const { result, rerender, fail } = await resumePendingSwitch();
  act(() => trimSubtitleCache());
  await act(async () => rerender({ work: onlineAlbum(2, available), index: 0 }));
  invoke.mockClear();
  await fail();
  expect(result.current.path).toBe(available ? remoteFile("手选", 2).path : null);
  if (available) expect(invoke).toHaveBeenCalledExactlyOnceWith("subtitle:parse", { path: remoteFile("手选", 2).url });
  else expect(invoke).not.toHaveBeenCalled();
});

it("首次自动匹配还在读取时改选失败，沿用自动结果，换签后仍标示失败行并用新地址重试", async () => {
  let finish!: (value: unknown) => void;
  invoke.mockReset().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(new Error("网络连接失败。")).mockResolvedValue([cue("手选")]);
  const { result, rerender } = play();
  act(() => { void result.current.select(remoteFile("手选")); });
  await act(async () => finish([cue("自动")]));
  expect(result.current.cues).toEqual([cue("自动")]);
  expect(invoke).toHaveBeenCalledTimes(2);
  await act(async () => rerender({ work: onlineAlbum(2), index: 0 }));
  expect(result.current.detailSelection?.failed?.path).toBe(remoteFile("手选", 2).path);
  await act(async () => result.current.selection?.retry?.());
  expect(result.current.path).toBe(remoteFile("手选", 2).path);
});

it("播放前手选与自动匹配均因断网失败，恢复网络后重试仍以手选文件为准", async () => {
  const work = onlineAlbum();
  let reject!: (reason: Error) => void;
  invoke.mockReset().mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }))
    .mockRejectedValueOnce(new Error("自动匹配失败")).mockResolvedValue([cue("手选")]);
  const { result, rerender } = renderHook((playing: boolean) => usePlaybackSubtitles(
    playing ? work.id : undefined, playing ? work.mediaFiles[0] : null, work.id, playing ? work : null,
  ), { initialProps: false });
  act(() => { void result.current.selectForDetail(remoteFile("手选")); });
  await act(async () => rerender(true));
  await act(async () => reject(new Error("网络连接失败。")));
  expect(result.current.detailSelection?.failed?.path).toBe(remoteFile("手选").path);
  await act(async () => result.current.selection?.retry?.());
  expect(result.current.path).toBe(remoteFile("手选").path);
});

it("切换失败保留旧字幕和原选择，重试或改选会压过迟到的结果", async () => {
  const work = onlineAlbum();
  invoke.mockReset().mockResolvedValue([cue("自动")]);
  const { result, rerender } = play(work);
  await waitFor(() => expect(result.current.path).toBe(remoteFile("A").path));
  invoke.mockRejectedValueOnce(new Error("网络连接失败。"));
  await act(async () => result.current.select(remoteFile("手选")));
  expect(result.current.selection?.error).toBe("网络连接失败。");
  expect(result.current.cues[0].sourceText).toBe("自动");
  let reject!: (reason: unknown) => void;
  invoke.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));
  act(() => result.current.selection?.retry?.());
  expect(result.current.selection?.pendingPath).toBe(remoteFile("手选").path);
  await act(async () => result.current.select(remoteFile("B")));
  await act(async () => reject(new Error("旧失败")));
  expect(result.current.path).toBe(remoteFile("B").path);
  expect(result.current.selection).toBeUndefined();
  invoke.mockRejectedValueOnce(new Error("网络连接失败。"));
  await act(async () => result.current.select(remoteFile("手选")));
  await act(async () => rerender({ work, index: 1 }));
  await act(async () => rerender({ work, index: 0 }));
  expect(result.current.path).toBe(remoteFile("B").path);
  expect(result.current.error).toBeNull();
});

it("手选文件从刷新清单消失，明确提示并回退自动字幕，清账号后不带回旧习惯", async () => {
  const work = onlineAlbum();
  invoke.mockReset().mockImplementation(async (_channel, { path }) => [cue(path)]);
  const { result, rerender } = play(work);
  await act(async () => result.current.select(remoteFile("手选")));
  const first = result.current.cues;
  act(() => clearRemoteSubtitles(work.id));
  await act(async () => rerender({ work: { ...work }, index: 0 }));
  expect(result.current.path).toBe(remoteFile("手选").path);
  expect(result.current.cues).not.toBe(first);
  act(() => clearRemoteSubtitles(work.id));
  await act(async () => rerender({ work: onlineAlbum(2), index: 0 }));
  expect(result.current.path).toBe(remoteFile("手选", 2).path);
  act(() => clearRemoteSubtitles(work.id));
  await act(async () => rerender({ work: onlineAlbum(3, false), index: 0 }));
  expect(result.current.path).toBe(remoteFile("A").path);
  expect(result.current.selection?.error).toMatch(/不在当前文件列表.*自动匹配/);
  expect(result.current.selection?.retry).toBeUndefined();
  act(() => result.current.selection?.dismiss?.());
  expect(result.current.selection).toBeUndefined();
  await act(async () => rerender({ work, index: 0 }));
  await act(async () => result.current.select(remoteFile("手选")));
  act(() => clearRemoteSubtitles());
  expect(result.current.cues).toHaveLength(0);
  expect(result.current.selection).toBeUndefined();
  await act(async () => rerender({ work: onlineAlbum(4), index: 0 }));
  expect(result.current.path).toBe(remoteFile("A").path);
});

it("签名在手选过程中更新，旧返回晚到也不能覆盖最新字幕", async () => {
  const work = onlineAlbum();
  invoke.mockReset().mockResolvedValue([cue("自动")]);
  const { result, rerender } = play(work);
  await waitFor(() => expect(result.current.path).toBe(remoteFile("A").path));
  let finish!: (data: unknown) => void;
  let renewed!: (data: unknown) => void;
  invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockReturnValueOnce(new Promise(resolve => { renewed = resolve; }));
  act(() => { void result.current.select(remoteFile("手选")); });
  await act(async () => rerender({ work: onlineAlbum(2), index: 0 }));
  expect(result.current.cues[0].sourceText).toBe("自动");
  expect(result.current.selection?.pendingPath).toBe(remoteFile("手选", 2).path);
  await act(async () => renewed([cue("新签名")]));
  await act(async () => finish([cue("过期签名")]));
  expect(result.current.path).toBe(remoteFile("手选", 2).path);
  expect(result.current.cues[0].sourceText).toBe("新签名");
  expect(invoke).toHaveBeenLastCalledWith("subtitle:parse", { path: remoteFile("手选", 2).url });
});

it("目录删除自动匹配的字幕时停用失效条目，不再访问旧地址", async () => {
  invoke.mockReset().mockResolvedValue([cue("自动")]);
  const { result, rerender } = play();
  await waitFor(() => expect(result.current.path).toBe(remoteFile("A").path));
  const removed = { ...onlineAlbum(), subtitleFiles: [] };
  await act(async () => rerender({ work: removed, index: 0 }));
  expect(result.current.cues).toHaveLength(0);
  expect(result.current.path).toBeNull();
  expect(result.current.selection?.error).toContain("不在当前文件列表");
  expect(result.current.selection?.retry).toBeUndefined();
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("本地 A → B → A 每次回到宿主核验权限与版本，仅内容有变化时重新解析", async () => {
  vi.stubGlobal("dlsitePlayer", { isTauri: true });
  const local = (name: string) => ({ path: "/sub/" + name, url: "http://127.0.0.1:2020/" + name, relativePath: name });
  const work = {
    id: "local:12", sourceType: "generic_folder",
    mediaFiles: ["A", "B"].map(name => ({ type: "audio", ...local(name + ".mp3"), matchedSubtitle: local(name + ".lrc") })),
    subtitleFiles: ["A.lrc", "B.lrc", "manual.srt"].map(local),
  } as LibraryWorkSummary;
  let revision = "1";
  let parsed = 0;
  invoke.mockReset().mockImplementation(async (_channel, { path, localRevision }) => {
    if (localRevision === revision) return { revision, unchanged: true };
    parsed++;
    return { revision, cues: [cue(path + revision)] };
  });
  const { result, rerender } = play(work);
  await waitFor(() => expect(result.current.path).toBe(local("A.lrc").path));
  await act(async () => result.current.select(local("manual.srt")));
  const first = result.current.cues;
  await act(async () => rerender({ work, index: 1 }));
  await act(async () => rerender({ work, index: 0 }));
  expect(result.current.path).toBe(local("manual.srt").path);
  expect(result.current.cues).toBe(first);
  expect(invoke).toHaveBeenLastCalledWith("subtitle:parse", { path: local("manual.srt").url, localRevision: "1" });
  expect(parsed).toBe(3);
  revision = "2";
  await act(async () => result.current.select(local("manual.srt")));
  expect(result.current.cues[0].sourceText).toBe(local("manual.srt").url + "2");
  expect(parsed).toBe(4);
  act(() => clearLocalSubtitles("local:other"));
  await act(async () => result.current.select(local("manual.srt")));
  expect(parsed).toBe(4);
  // The directory query can keep its original object when only file contents change.
  await act(async () => clearLocalSubtitles(work.id));
  expect(result.current.path).toBe(local("manual.srt").path);
  expect(parsed).toBe(5);
  expect(invoke).toHaveBeenLastCalledWith("subtitle:parse", { path: local("manual.srt").url, localRevision: "" });
  const remounted = {
    ...work,
    mediaFiles: work.mediaFiles.map(row => ({ ...row, path: "/new" + row.path })),
    subtitleFiles: work.subtitleFiles.map(row => ({ ...row, path: "/new" + row.path, url: row.url + "?mount=2" })),
  };
  await act(async () => rerender({ work: remounted, index: 0 }));
  expect(result.current.path).toBe("/new/sub/manual.srt");
  expect(invoke).toHaveBeenLastCalledWith("subtitle:parse", { path: local("manual.srt").url + "?mount=2", localRevision: "" });
  await act(async () => rerender({ work, index: 1 }));
  invoke.mockRejectedValueOnce(new Error("此字幕不在当前资料库中。"));
  await act(async () => rerender({ work, index: 0 }));
  expect(result.current.cues).toHaveLength(0);
  expect(result.current.error).toBe("此字幕不在当前资料库中。");
});
