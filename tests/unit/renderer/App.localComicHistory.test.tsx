import { onlineManager } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import App from "../../../src/renderer/App";
import type { LibraryWorkSummary } from "../../../src/shared/types";

const edition = (key: string, name: string) => {
  const id = "voice-comic:local:media:voice-comic-file-" + key.repeat(64);
  return { id, path: id, type: "video" as const, relativePath: name + ".mp4", durationMs: null,
    url: `http://127.0.0.1:45678/kuma/${"a".repeat(32)}/${key.repeat(80)}/file.mp4` };
};
const original = edition("b", "日文"), translated = edition("c", "汉化");
const work: LibraryWorkSummary = {
  id: "voice-comic:local:work:voice-comic:RJ01234567", title: "山间来信", language: "unknown",
  rjCode: "RJ01234567", externalId: "RJ01234567", creator: null, sourceType: "manual", workKind: "folder",
  audioCount: 0, videoCount: 2, imageCount: 0, hasSubtitles: false, progress: 0, lastPlayedAt: null,
  rootPaths: [], coverPath: null, mediaFiles: [original, translated], subtitleFiles: [],
  metadataJson: { provider: "voice-comic", voiceComicSourceId: "local",
    voiceComicEditions: { [original.id]: "original", [translated.id]: "translated" } },
};

function start(mobile: boolean, played = false) {
  const lastPlayedAt = "2026-12-01T03:00:00.000Z";
  const entry = played ? {
    ...work, lastPlayedAt, progress: 0.21, mediaFiles: [original, { ...translated, durationMs: 200_000 }],
    metadataJson: { ...work.metadataJson, voiceComicLastPlayedMediaId: translated.id, voiceComicLastPositionMs: 42_000 },
  } : work;
  // Keep the saved title out of the first page. An index entry has no playback URL.
  const first = { ...work, id: "voice-comic:local:work:voice-comic:RJ01000000", title: "第一部",
    rjCode: "RJ01000000", externalId: "RJ01000000", mediaFiles: [edition("d", "日文")], videoCount: 1, metadataJson: {} };
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    switch (channel) {
      case channels.settingsGet: return payload === "voiceComic.enabled" ? true : null;
      case channels.favoriteList: return [{ id: work.id, remote: null }];
      case channels.collectionList: return [{ id: 1, name: "周末看", workIds: [work.id] }];
      case channels.voiceComicGetConfig: return { configured: false, sourceId: null, serviceUrl: "", hasToken: false };
      case channels.voiceComicGetConnection: return { configured: false, needsSetup: true, serviceUrl: "" };
      case channels.voiceComicRecentWorks: return played ? [entry] : [];
      case channels.voiceComicRememberWork: return { lastPlayedAt };
      case channels.voiceComicLocalRoots: return {
        roots: [{ id: 1, name: "漫画", path: mobile ? "" : "/comics", workCount: 2, imported: mobile }], workCount: 2,
      };
      case channels.voiceComicLocalList: {
        const { mode, ids, cursor } = payload as { mode: string; ids?: string[]; cursor?: string };
        if (mode === "page") return { items: [cursor ? entry : first], totalCount: 2, nextCursor: cursor ? null : first.id };
        if (mode === "index") return [first, work].map(row => ({
          ...row, mediaFiles: row.mediaFiles.map(({ id, type }) => ({ id, type })),
        }));
        return [first, entry].filter(row => ids?.includes(row.id));
      }
      case channels.playbackGetState: return payload === translated.id ? { positionMs: 42_000, durationMs: 200_000 } : null;
      case channels.playbackSaveState: return { ok: true };
      case channels.libraryListWorks: case channels.libraryListRoots: case channels.kikoeruAccounts: return [];
      default: return null;
    }
  });
  vi.stubGlobal("dlsitePlayer", { isTauri: true, supportsVoiceComics: true, supportsLocalComics: true, isMobile: mobile,
    platform: mobile ? "ios" : "darwin", invoke, on: () => () => {} });
  return { invoke, ...render(<App />) };
}

beforeEach(() => {
  onlineManager.setOnline(false);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: false });
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
});
afterEach(async () => {
  cleanup();
  // The video dock releases its media in a microtask after the player unmounts.
  await Promise.resolve();
  onlineManager.setOnline(true);
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const button = (name: string | RegExp) => screen.findByRole("button", { name });
const card = () => button("打开作品 山间来信");

async function openList(mobile: boolean, name: string) {
  if (mobile && name !== "我喜欢的") fireEvent.click(await button("自建列表"));
  fireEvent.click(await button(new RegExp("^" + name)));
}

it.each([false, true])("从最近播放移除本地漫画，重启后在列表中续播汉化版可恢复记录，移动端 %s", async mobile => {
  const { rerender, invoke } = start(mobile, true);
  expect(await card()).toHaveAccessibleDescription("播放进度 21%");
  fireEvent.click(await button("管理"));
  fireEvent.click(screen.getByRole("checkbox", { name: "选择作品 山间来信" }));
  fireEvent.click(await button("移除"));
  expect(screen.queryByText("山间来信")).toBeNull();
  rerender(<App key="restart" />);
  await screen.findByText(/暂无最近播放/);
  expect(screen.queryByText("山间来信")).toBeNull();

  await openList(mobile, "周末看");
  fireEvent.click(await card());
  const video = await screen.findByLabelText("正在播放视频") as HTMLVideoElement;
  expect(video).toHaveAttribute("src", translated.url);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.voiceComicRememberWork,
    { workId: work.id, mediaId: translated.id }));
  Object.defineProperty(video, "duration", { configurable: true, value: 200 });
  fireEvent.loadedMetadata(video);
  await waitFor(() => expect(video.currentTime).toBe(42));
  fireEvent.click(await button("返回"));
  fireEvent.click(within(screen.getByLabelText("资料库导航")).getByRole("button", { name: mobile ? "播放列表" : "最近播放" }));
  const recent = within(await screen.findByRole("region", { name: "最近播放" }));
  expect(await recent.findByRole("button", { name: "打开作品 山间来信" })).toBeVisible();
  expect(invoke.mock.calls.some(([channel]) => channel === channels.voiceComicListWorks)).toBe(false);
});

it.each([
  { name: "我喜欢的", mobile: false }, { name: "我喜欢的", mobile: true },
  { name: "周末看", mobile: false }, { name: "周末看", mobile: true },
])("离线冷启动从「$name」刷新并播放未看过的本地漫画，移动端 $mobile", async ({ name, mobile }) => {
  const { invoke } = start(mobile);
  await openList(mobile, name);
  expect(await card()).toBeVisible();
  fireEvent.click(await button("刷新"));
  expect(await screen.findByText("列表已刷新。")).toBeVisible();
  expect(invoke.mock.calls.some(([channel]) => channel === channels.voiceComicRememberWork)).toBe(false);
  fireEvent.click(await card());
  expect(await screen.findByLabelText("正在播放视频")).toHaveAttribute("src", original.url);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.voiceComicRememberWork,
    { workId: work.id, mediaId: original.id }));
  expect(invoke.mock.calls.some(([channel]) => channel === channels.voiceComicListWorks)).toBe(false);
});
