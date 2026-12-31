import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "../../../src/renderer/App";
import { channels } from "../../../src/main/ipc/channels";
import type { NativeAudio, NativeAudioState } from "../../../src/shared/nativeAudio";
import type { LibraryWorkSummary } from "../../../src/shared/types";

const works: LibraryWorkSummary[] = ["海岸", "星夜"].map((title, i) => ({
  id: "local:" + i, title, sourceType: "local", externalId: null, rjCode: null,
  workKind: "folder", language: "ja", creator: "蓝屋", coverPath: null, rootPaths: ["/music/" + i],
  audioCount: 3, imageCount: 0, videoCount: 1, hasSubtitles: false, progress: 0,
  lastPlayedAt: "2026-10-0" + (4 - i) + "T00:00:00Z", subtitleFiles: [], metadataJson: null,
  mediaFiles: ["开场.wav", "正篇/YES/分支/晚风.wav", "正篇/YES/分支/结尾.wav", "附录/演示.mp4"].map((relativePath, j) => ({
    id: i + "-" + j, type: j === 3 ? "video" : "audio", relativePath,
    path: "/music/" + i + "/" + j, url: "file:///music/" + i + "/" + j,
  })),
}));
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));

function mount(mobile = false, nativeAudio?: NativeAudio, library = works) {
  const invoke = vi.fn(async (channel: string) => {
    if (channel === channels.libraryListWorks) return library;
    if (channel === channels.settingsGet || channel === channels.playbackGetState) return null;
    return [];
  });
  vi.stubGlobal("dlsitePlayer", { invoke, nativeAudio, on: () => () => {},
    isTauri: true, isMobile: mobile, platform: mobile ? "ios" : "darwin" });
  const { container } = render(<App />);
  return { invoke, container };
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: false });
    this.dispatchEvent(new Event("play"));
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: true });
    this.dispatchEvent(new Event("pause"));
  });
});

afterEach(async () => {
  cleanup();
  await Promise.resolve();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each([false, true])("文件队列定位到深层分支，不改暂停位置或临时队列，返回保留原列表，移动端 %s", async mobile => {
  const { container, invoke } = mount(mobile);
  fireEvent.click(await screen.findByRole("button", { name: "打开作品 海岸" }));
  fireEvent.click(await screen.findByRole("tab", { name: /文件/ }));
  click("展开文件夹 YES");
  click("展开文件夹 分支");
  click("播放音轨 晚风.wav");
  await screen.findByRole("button", { name: "暂停" });
  const audio = container.querySelector("audio")!;
  audio.currentTime = 24;
  fireEvent.timeUpdate(audio);
  click("暂停");
  click("返回作品库");
  await screen.findByRole("button", { name: "打开作品 海岸" });
  container.querySelector(".local-library-body")!.scrollTop = 177;
  click("打开正在播放详情");
  await screen.findByRole("button", { name: "定位当前音轨" });
  expect(button("定时关闭")).toBeEnabled();
  invoke.mockClear();
  vi.mocked(HTMLMediaElement.prototype.play).mockClear();
  vi.mocked(HTMLMediaElement.prototype.load).mockClear();
  click("定位当前音轨");
  const files = within(await screen.findByRole("tabpanel", { name: /文件/ }));
  expect(files.getByRole("button", { name: "收起文件夹 分支" })).toBeVisible();
  expect(files.getByRole("button", { name: "播放音轨 晚风.wav" })).toHaveAttribute("aria-current", "true");
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();
  expect(invoke.mock.calls.some(([c]) => c === channels.playbackGetState)).toBe(false);
  expect(container.querySelector("audio")).toBe(audio);
  expect(audio.currentTime).toBe(24);
  expect(audio.paused).toBe(true);
  if (!mobile) {
    click("播放队列");
    expect(screen.getAllByRole("button", { name: /^播放队列第/ })).toHaveLength(2);
    click("播放队列");
  }
  click("返回作品库");
  await screen.findByRole("button", { name: "打开作品 海岸" });
  expect(container.querySelector(".local-library-body")!.scrollTop).toBe(177);
});

it.each([false, true])("从别的作品定位当前音轨，逐层返回原文件夹和列表的浏览位置，移动端 %s", async mobile => {
  const { container } = mount(mobile);
  fireEvent.click(await screen.findByRole("button", { name: "打开作品 海岸" }));
  fireEvent.click(await screen.findByRole("button", { name: "播放音轨 开场.wav" }));
  await screen.findByRole("button", { name: "暂停" });
  const audio = container.querySelector("audio")!;
  audio.currentTime = 38;
  fireEvent.timeUpdate(audio);
  click("返回作品库");
  await screen.findByRole("button", { name: "打开作品 星夜" });
  container.querySelector(".local-library-body")!.scrollTop = 177;
  click("打开作品 星夜");
  fireEvent.click(await screen.findByRole("tab", { name: /文件/ }));
  click("展开文件夹 YES");
  click("展开文件夹 分支");
  const detail = () => screen.getByRole("region", { name: "作品详情" });
  const original = detail();
  original.closest(".detail-stack")!.scrollTop = 463;
  vi.mocked(HTMLMediaElement.prototype.play).mockClear();
  vi.mocked(HTMLMediaElement.prototype.load).mockClear();

  click("打开正在播放详情");
  fireEvent.click(await screen.findByRole("button", { name: "定位当前音轨" }));
  expect(within(detail()).getByRole("heading", { name: "海岸" })).toBeVisible();
  expect(within(detail()).getByRole("button", { name: "播放音轨 开场.wav" })).toHaveAttribute("aria-current", "true");
  expect(original.closest("[inert]")).toBeInTheDocument();
  click("打开正在播放详情");
  fireEvent.click(await screen.findByRole("button", { name: "定位当前音轨" }));
  expect(container.querySelectorAll(".detail-stack")).toHaveLength(2);
  detail().closest(".detail-stack")!.scrollTop = 56;
  click("返回上一部作品");

  expect(detail()).toBe(original);
  expect(within(detail()).getByRole("heading", { name: "星夜" })).toBeVisible();
  const files = within(detail()).getByRole("tabpanel", { name: /文件/ });
  expect(within(files).getByRole("button", { name: "收起文件夹 分支" })).toBeVisible();
  expect(detail().closest(".detail-stack")!.scrollTop).toBe(463);
  click("返回作品库");
  await screen.findByRole("button", { name: "打开作品 星夜" });
  expect(container.querySelector(".local-library-body")!.scrollTop).toBe(177);
  expect(container.querySelector("audio")).toBe(audio);
  expect(audio.currentTime).toBe(38);
  expect(audio.paused).toBe(false);
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();
});

it.each([false, true])("混合目录定位当前视频，视频节点和播放状态不变，移动端 %s", async mobile => {
  const { container } = mount(mobile);
  fireEvent.click(await screen.findByRole("button", { name: "打开作品 海岸" }));
  fireEvent.click(await screen.findByRole("tab", { name: /视频/ }));
  click("播放视频 演示.mp4");
  const video = await screen.findByLabelText("正在播放视频缩略图") as HTMLVideoElement;
  await waitFor(() => expect(video.paused).toBe(false));
  video.currentTime = 12;
  click("打开正在播放详情");
  await screen.findByRole("button", { name: "定位当前视频" });
  expect(button("定时关闭")).toBeEnabled();
  vi.mocked(HTMLMediaElement.prototype.load).mockClear();
  click("定位当前视频");
  const videos = within(await screen.findByRole("tabpanel", { name: /视频/ }));
  expect(videos.getByRole("button", { name: "播放视频 演示.mp4" })).toHaveAttribute("aria-current", "true");
  expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();
  expect(container.querySelector("video")).toBe(video);
  expect(video.paused).toBe(false);
  expect(video.currentTime).toBe(12);
  // Locating within the same work must not create a second copy to dismiss.
  click("返回作品库");
  await screen.findByRole("button", { name: "打开作品 海岸" });
  expect(screen.queryByRole("region", { name: "作品详情" })).toBeNull();
});

it.each([false, true])("文件队列从视频切到音频后清除视频播放标记，移动端 %s", async mobile => {
  const work = { ...works[0], audioCount: 1, mediaFiles: [
    { ...works[0].mediaFiles[3], relativePath: "附录/00.mp4" },
    { ...works[0].mediaFiles[0], relativePath: "附录/01.wav" },
  ] };
  const { container } = mount(mobile, undefined, [work]);
  fireEvent.click(await screen.findByRole("button", { name: "打开作品 海岸" }));
  fireEvent.click(await screen.findByRole("tab", { name: /文件/ }));
  click("播放视频 00.mp4");
  const video = await screen.findByLabelText("正在播放视频缩略图") as HTMLVideoElement;
  await waitFor(() => expect(video.paused).toBe(false));
  expect(button("播放视频 00.mp4")).toHaveAttribute("aria-current", "true");
  click("下一项");
  await waitFor(() => expect(container.querySelector("audio")?.paused).toBe(false));
  expect(screen.queryByLabelText("正在播放视频缩略图")).toBeNull();
  expect(button("播放视频 00.mp4")).not.toHaveAttribute("aria-current", "true");
  fireEvent.click(screen.getByRole("tab", { name: /文件/ }));
  expect(button("播放音轨 01.wav")).toHaveAttribute("aria-current", "true");
});

it.each([false, true])("图片翻页遵循打开时的文件树或图片列表顺序，移动端 %s", async mobile => {
  const images = ["插画/1.jpg", "0.jpg", "插画/10.jpg", "插画/2.jpg"].map(relativePath => ({
    id: relativePath, type: "image" as const, relativePath,
    path: "/music/" + relativePath, url: "file:///music/" + relativePath,
  }));
  mount(mobile, undefined, [{ ...works[0], imageCount: images.length, mediaFiles: [...works[0].mediaFiles, ...images] }]);
  fireEvent.click(await screen.findByRole("button", { name: "打开作品 海岸" }));
  for (const [tab, expected] of [
    [/文件/, ["插画/2.jpg", "插画/10.jpg", "0.jpg"]],
    [/图片/, ["0.jpg", "插画/10.jpg", "插画/2.jpg"]],
  ] as const) {
    fireEvent.click(await screen.findByRole("tab", { name: tab }));
    click("预览图片 1.jpg");
    const dialog = await screen.findByRole("dialog", { name: "图片查看" });
    expect(within(dialog).getByRole("img")).toHaveAttribute("alt", "插画/1.jpg");
    for (const path of expected) {
      fireEvent.keyDown(dialog, { key: "ArrowRight" });
      expect(within(dialog).getByRole("img")).toHaveAttribute("alt", path);
    }
    fireEvent.keyDown(dialog, { key: "Escape" });
  }
});

it("锁屏切歌后重载，文件队列仍能直接展开新的分支文件", async () => {
  const saved: NativeAudioState = {
    revision: 3, sequence: 2, serial: 2, id: 2, index: 1, queueLength: 2, temporary: true, fromFileTree: true,
    phase: "playing", autoplay: true, positionMs: 5000, durationMs: 60000, volume: 1,
    canNext: false, canPrevious: true,
    catalog: works[0].mediaFiles.slice(1, 3).map(item => [works[0].id, item.relativePath, "audio", item.id]),
  };
  const command = vi.fn<NativeAudio["command"]>(async request => request.op === "snapshot" ? saved : null);
  mount(true, { command, onState() { return vi.fn(); } });
  fireEvent.click(await screen.findByRole("button", { name: "打开正在播放详情" }));
  fireEvent.click(await screen.findByRole("button", { name: "定位当前音轨" }));
  const files = within(await screen.findByRole("tabpanel", { name: /文件/ }));
  expect(files.getByRole("button", { name: "播放音轨 结尾.wav" })).toHaveAttribute("aria-current", "true");
  expect(command.mock.calls.map(([op]) => op.op)).toEqual(["snapshot", "snapshot"]);
});

it("重载后锁屏跨作品切歌，定位跟随当前作品且不给原生播放器发送切歌或重建命令", async () => {
  const saved: NativeAudioState = {
    revision: 3, sequence: 1, serial: 1, id: 1, index: 0, queueLength: 2, temporary: true,
    phase: "playing", autoplay: true, positionMs: 12000, durationMs: 60000, volume: 1,
    canNext: true, canPrevious: false,
    catalog: works.map(work => [work.id, work.mediaFiles[1].relativePath, "audio", work.mediaFiles[1].id]),
  };
  let emit!: (state: NativeAudioState) => void;
  const command = vi.fn<NativeAudio["command"]>(async request => request.op === "snapshot" ? saved : null);
  mount(true, { command, onState(listener) { emit = listener; return vi.fn(); } });
  fireEvent.click(await screen.findByRole("button", { name: "打开正在播放详情" }));
  await screen.findByRole("button", { name: "定位当前音轨" });
  act(() => emit({ ...saved, sequence: 2, index: 1, id: 2, positionMs: 3500 }));
  await screen.findByRole("heading", { name: "星夜" });
  click("定位当前音轨");
  const detail = within(await screen.findByRole("region", { name: "作品详情" }));
  expect(detail.getByRole("heading", { name: "星夜" })).toBeVisible();
  expect(detail.getByRole("button", { name: "播放音轨 晚风.wav" })).toHaveAttribute("aria-current", "true");
  expect(command.mock.calls.map(([op]) => op.op)).toEqual(["snapshot", "snapshot"]);
});
