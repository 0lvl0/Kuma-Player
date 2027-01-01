import { createRef } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { VideoPlayer } from "../../../src/renderer/voiceComicWeb/VideoPlayer";
import { readWatchHistory } from "../../../src/renderer/voiceComicWeb/history";

beforeEach(() => {
  // jsdom does not implement the native dialog or video player.
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.open = true; },
    close(this: HTMLDialogElement) { this.open = false; },
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  localStorage.clear();
});

function mount() {
  const ref = createRef<HTMLVideoElement>();
  const onClose = vi.fn();
  const version = { id: "v", title: "海岸.webm", format: "WEBM", edition: "original" as const, durationMs: 90000 };
  const work = { id: "w", title: "海岸", code: null, circle: null, coverUrl: null, addedAt: "",
    durationMs: 90000, versions: [version], tags: [] };
  render(<VideoPlayer work={work} version={version} videoRef={ref} resumeSeconds={34}
    mediaUrl="/__voice-comic-test/api/media/v" onClose={onClose} />);
  return { video: ref.current!, onClose };
}

it("首次取流返回 HTTP 错误时提示检查连接，重试后再从上次进度开始", () => {
  const { video } = mount();
  // Chromium reports MEDIA_ERR_SRC_NOT_SUPPORTED for a 502 before metadata, too.
  Object.defineProperty(video, "error", { configurable: true, value: { code: 4 } });
  fireEvent.error(video);
  expect(screen.getByRole("alert")).toHaveTextContent("检查连接");
  expect(readWatchHistory()).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(video.play).toHaveBeenCalledOnce();
  expect(screen.queryByRole("alert")).toBeNull();
  Reflect.deleteProperty(video, "error");
  fireEvent.loadedMetadata(video);
  expect(video.currentTime).toBe(34);
  fireEvent.playing(video);
  expect(readWatchHistory()).toEqual([{ workId: "w", versionId: "v", seconds: 34, completed: false }]);
});

it("只有点按遮罩时关闭，拖选标题后在播放器外松手不会打断播放", () => {
  const { onClose } = mount();
  const dialog = screen.getByRole("dialog");
  const pointer = (target: HTMLElement, type: string, clientX: number) =>
    fireEvent(target, Object.assign(new MouseEvent(type, { bubbles: true, clientX }), { pointerId: 1, isPrimary: true }));
  const release = () => {
    pointer(dialog, "pointerup", 20);
    fireEvent.click(dialog, { detail: 1, clientX: 20 });
  };
  pointer(screen.getByRole("heading"), "pointerdown", 100);
  release();
  pointer(dialog, "pointerdown", 70);
  release();
  expect(onClose).not.toHaveBeenCalled();
  pointer(dialog, "pointerdown", 21);
  release();
  expect(onClose).toHaveBeenCalledOnce();
});

it("断流后浏览器没有发出暂停事件，重试仍从最后播放的位置继续", () => {
  const { video } = mount();
  fireEvent.loadedMetadata(video);
  fireEvent.playing(video);
  video.currentTime = 36.5;
  fireEvent.error(video);
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  video.currentTime = 0;
  fireEvent.loadedMetadata(video);
  expect(video.currentTime).toBe(36);
});

it("断流后只收到 stalled 事件也能重试，恢复缓冲后收起提示，不自动重载", () => {
  const { video } = mount();
  let paused = false;
  Object.defineProperty(video, "paused", { get: () => paused });
  Object.defineProperty(video, "readyState", { configurable: true, value: 2 });
  fireEvent.stalled(video);
  expect(screen.getByRole("button", { name: "重试" })).toBeVisible();
  expect(video.load).not.toHaveBeenCalled();
  paused = true;
  fireEvent.pause(video);
  expect(screen.queryByRole("alert")).toBeNull();
  paused = false;
  fireEvent.waiting(video);
  expect(screen.getByRole("button", { name: "重试" })).toBeVisible();
  fireEvent.canPlay(video);
  expect(screen.queryByRole("alert")).toBeNull();
  Object.defineProperty(video, "readyState", { value: 4 });
  fireEvent.stalled(video);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("断流后时钟空转只保存到当时的缓冲段末尾，手动跳转后按新段保存", () => {
  const { video } = mount();
  fireEvent.loadedMetadata(video);
  fireEvent.playing(video);
  const ranges = [[0, 4.4], [33, 38.7], [60, 71.2]];
  Object.defineProperty(video, "buffered", { value: {
    length: ranges.length, start: (i: number) => ranges[i][0], end: (i: number) => ranges[i][1],
  } });
  Object.defineProperty(video, "error", { value: { code: 2 } });
  video.currentTime = 35.1;
  fireEvent.error(video);
  video.currentTime = 37.2;
  fireEvent.pause(video);
  expect(readWatchHistory()[0].seconds).toBe(37);
  video.currentTime = 61;
  fireEvent(window, new Event("pagehide"));
  expect(readWatchHistory()[0].seconds).toBe(38);
  video.currentTime = 1.5;
  fireEvent.seeked(video);
  video.currentTime = 8.2;
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  video.currentTime = 0;
  fireEvent.loadedMetadata(video);
  expect(video.currentTime).toBe(4);
  fireEvent.playing(video);
  video.currentTime = 9.1;
  fireEvent.pause(video);
  expect(readWatchHistory()[0].seconds).toBe(9);
});

it("断流后缓冲数据不可读时仍按当前进度续播", () => {
  const { video } = mount();
  fireEvent.loadedMetadata(video);
  fireEvent.playing(video);
  Object.defineProperty(video, "error", { value: { code: 2 } });
  Object.defineProperty(video, "buffered", { get: () => { throw new DOMException("unavailable"); } });
  video.currentTime = 36.1;
  fireEvent.error(video);
  video.currentTime = 37.8;
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  video.currentTime = 0;
  fireEvent.loadedMetadata(video);
  expect(video.currentTime).toBe(37);
});

it("只收到 stalled 且时钟越过缓冲区时才提示重试，数据恢复后不干预播放", () => {
  const { video } = mount();
  fireEvent.loadedMetadata(video);
  fireEvent.playing(video);
  let end = 38.2;
  Object.defineProperty(video, "buffered", { value: { length: 1, start: () => 0, end: () => end } });
  Object.defineProperty(video, "readyState", { value: 4 });
  Object.defineProperty(video, "paused", { value: false });
  video.currentTime = 36.5;
  fireEvent.stalled(video);
  video.currentTime = 37.6;
  fireEvent.timeUpdate(video);
  expect(screen.queryByRole("alert")).toBeNull();
  video.currentTime = 41.5;
  fireEvent.timeUpdate(video);
  expect(readWatchHistory()[0].seconds).toBe(38);
  expect(screen.getByRole("button", { name: "重试" })).toBeVisible();
  end = 39.1;
  fireEvent.progress(video);
  fireEvent.stalled(video);
  expect(screen.getByRole("button", { name: "重试" })).toBeVisible();
  fireEvent(window, new Event("pagehide"));
  expect(readWatchHistory()[0].seconds).toBe(39);
  video.currentTime = 37.5;
  fireEvent.seeked(video);
  expect(screen.queryByRole("alert")).toBeNull();
  video.currentTime = 41.5;
  fireEvent.timeUpdate(video);
  expect(screen.getByRole("button", { name: "重试" })).toBeVisible();
  end = 60;
  fireEvent.progress(video);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  expect(video.currentTime).toBe(41.5);
  expect(video.pause).not.toHaveBeenCalled();
  expect(video.play).not.toHaveBeenCalled();
  expect(video.load).not.toHaveBeenCalled();
  video.currentTime = 43.1;
  fireEvent.pause(video);
  expect(readWatchHistory()[0].seconds).toBe(43);
});

it("先卡顿、再报网络错误时不丢失已经确认的缓冲边界", () => {
  const { video } = mount();
  fireEvent.loadedMetadata(video);
  fireEvent.playing(video);
  Object.defineProperty(video, "buffered", { value: { length: 1, start: () => 0, end: () => 38.2 } });
  video.currentTime = 36.5;
  fireEvent.stalled(video);
  video.currentTime = 42.3;
  Object.defineProperty(video, "error", { value: { code: 2 } });
  fireEvent.error(video);
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  video.currentTime = 0;
  fireEvent.loadedMetadata(video);
  expect(video.currentTime).toBe(38);
});
