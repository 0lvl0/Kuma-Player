import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import App from "../../../src/renderer/App";
import type { LibraryWorkSummary } from "../../../src/shared/types";

const album: LibraryWorkSummary = {
  id: "local:coast", title: "海岸", sourceType: "local", externalId: null, rjCode: null,
  workKind: "folder", language: "ja", creator: null, coverPath: null, rootPaths: ["/coast"],
  audioCount: 3, imageCount: 0, videoCount: 0, hasSubtitles: false, progress: 0,
  lastPlayedAt: "2026-10-01T00:00:00Z", lastPlayedRelativePath: "A.wav", subtitleFiles: [], metadataJson: null,
  mediaFiles: ["A.wav", "B.wav", "C.wav"].map(relativePath => ({
    type: "audio", relativePath, path: "/coast/" + relativePath, url: "http://127.0.0.1:39100/kuma/" + relativePath,
  })),
};

async function openDetail(mobile: boolean, failLookup = false) {
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: false });
    this.dispatchEvent(new Event("play"));
  });
  const invoke = vi.fn(async (channel: string) => {
    if (channel === channels.libraryListWorks) return [album];
    if (channel === channels.settingsGet || channel === channels.playbackGetState) return null;
    if (channel === channels.mediaCacheResolve && failLookup) throw new Error("无法获取地址");
    return [];
  });
  let finishHead!: () => void, finishQueue!: () => void;
  const head = new Promise<void>(resolve => { finishHead = resolve; });
  const queue = new Promise<void>(resolve => { finishQueue = resolve; });
  let fullReads = 0;
  const read = vi.fn(async (_id: string, headOnly: boolean) => {
    if (headOnly) await head;
    else if (++fullReads === 1) await queue;
    return { scope: "coast", saved: { track: "0:audio:B.wav", repeatMode: "off" } };
  });
  const save = vi.fn(async (_id: string, _scope: string, _cursor: { track: string }) => true);
  vi.stubGlobal("dlsitePlayer", {
    isTauri: true, isMobile: mobile, platform: mobile ? "ios" : "darwin", invoke, on: () => () => {},
    supportsMediaCache: failLookup, queueHistory: { read, save, forget: vi.fn() },
  });
  const { container } = render(<App />);
  fireEvent.click(await screen.findByRole("button", { name: "打开作品 海岸" }));
  const detail = within(await screen.findByRole("region", { name: "作品详情" }));
  const button = (name: string) => detail.getByRole("button", { name });
  expect(read).toHaveBeenCalledWith(album.id, true);
  return { button, detail, container, play, save, read, finishHead, finishQueue };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each([false, true])("列表写 A、队列写 B 时，在历史读取中点播放只会播放和记录 B，移动端 %s", async mobile => {
  const { button, detail, container, play, save, read, finishHead, finishQueue } = await openDetail(mobile);
  fireEvent.click(button("播放"));
  expect(read).toHaveBeenCalledWith(album.id, false);
  await act(async () => finishHead());
  expect(button("取消准备")).toBeEnabled();
  expect(play).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  await act(async () => finishQueue());
  await detail.findByRole("button", { name: "从第 2 轨继续 B.wav" });
  expect(container.querySelector("audio")?.src).toBe(album.mediaFiles[1].url);
  expect(play).toHaveBeenCalledOnce();
  expect(save.mock.calls.map(([, , cursor]) => cursor.track)).toEqual(["0:audio:B.wav"]);
});

it.each(["取消准备", "播放音轨 C.wav"])("历史读取期间改为%s，迟到的队列不能接管", async choice => {
  const { button, container, play, save, finishHead, finishQueue } = await openDetail(true);
  fireEvent.click(button("播放"));
  fireEvent.click(button(choice));
  const cancelled = choice === "取消准备";
  if (!cancelled) await waitFor(() => expect(play).toHaveBeenCalledOnce());
  await act(async () => { finishQueue(); finishHead(); });
  expect(play).toHaveBeenCalledTimes(cancelled ? 0 : 1);
  expect(save.mock.calls.map(([, , cursor]) => cursor.track)).toEqual(cancelled ? [] : ["0:audio:C.wav"]);
  if (cancelled) expect(button("从第 2 轨继续 B.wav")).toBeEnabled();
  else expect(container.querySelector("audio")?.src).toBe(album.mediaFiles[2].url);
});

it("点播 C 的地址解析失败时，详情保留上次成功的 B", async () => {
  const { button, play, save, finishHead, finishQueue } = await openDetail(false, true);
  await act(async () => { finishHead(); finishQueue(); });
  expect(button("从第 2 轨继续 B.wav")).toBeEnabled();
  fireEvent.click(button("播放音轨 C.wav"));
  await screen.findByText(/无法获取播放地址/);
  expect(button("从第 2 轨继续 B.wav")).toBeEnabled();
  expect(play).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

it.each([false, true])("从文件点播后停止，详情只在成功起播时更新续播轨，地址失败 %s", async fail => {
  const { detail, save, read, finishHead, finishQueue } = await openDetail(false, fail);
  await act(async () => { finishHead(); finishQueue(); });
  fireEvent.click(detail.getByRole("tab", {name:/文件/}));
  fireEvent.click(detail.getByRole("button",{name:"播放音轨 C.wav"}));
  if (fail) {
    await screen.findByText(/无法获取播放地址/);
    expect(save).not.toHaveBeenCalled();
    expect(detail.getByRole("button",{name:"从第 2 轨继续 B.wav"})).toBeEnabled();
    return;
  }
  await waitFor(() => expect(save).toHaveBeenCalledWith(album.id, "coast",
    expect.objectContaining({track:"0:audio:C.wav",trackOnly:true}), undefined));
  read.mockResolvedValue({ scope: "coast", saved: { track: save.mock.calls[0][2].track, repeatMode: "off" } });
  fireEvent.click(screen.getByRole("button",{name:"停止播放"}));
  await detail.findByRole("button", {name:"从第 3 轨继续 C.wav"});
});
