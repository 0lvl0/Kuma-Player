import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { LibraryMediaItem } from "../../../src/shared/types";
import { usePlaybackSubtitles } from "../../../src/renderer/hooks/usePlaybackSubtitles";
import { clearRemoteSubtitles, readSubtitle } from "../../../src/renderer/hooks/remoteSubtitles";
import type { LibraryWorkSummary } from "../../../src/shared/types";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("../../../src/renderer/api/client", () => ({ api: { invoke } }));

afterEach(() => {
  clearRemoteSubtitles();
  vi.restoreAllMocks();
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
  clearRemoteSubtitles();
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

it("失败、非字幕结果、本地文件都不缓存", async () => {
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
  invoke.mockReset().mockResolvedValue([]);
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
