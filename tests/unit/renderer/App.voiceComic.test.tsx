import { focusManager, onlineManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../../../src/renderer/App";
import { openPlaylist } from "./openLibrarySection";
import { channels } from "../../../src/main/ipc/channels";
import type { LibraryWorkSummary } from "../../../src/shared/types";
import type { VoiceComicConnectionSettings, VoiceComicScanStatus } from "../../../src/shared/voiceComics";

vi.mock("../../../src/renderer/components/MediaCacheSettings", () => ({ MediaCacheSettings: () => null }));

const idleScan: VoiceComicScanStatus = { running: false, lastStartedAt: null, lastCompletedAt: null, lastError: null };

function comic(): LibraryWorkSummary {
  const original = "voice-comic:test:original", translated = "voice-comic:test:translated";
  return {
    id: "voice-comic:test:work-1", sourceType: "manual", externalId: null, rjCode: "RJ01234567",
    workKind: "folder", language: "ja", creator: "测试社团", title: "RJ01234567", coverPath: null,
    rootPaths: ["voice-comic:test"], audioCount: 0, imageCount: 0, videoCount: 2, hasSubtitles: false,
    progress: 0, lastPlayedAt: null, subtitleFiles: [],
    mediaFiles: [
      { id: original, type: "video", path: original, relativePath: "原版/RJ01234567.mp4", url: "voice-comic://media/test/original", durationMs: 200_000 },
      { id: translated, type: "video", path: translated, relativePath: "汉化/RJ01234567.mp4", url: "voice-comic://media/test/translated", durationMs: 200_000 },
    ],
    metadataJson: { provider: "voice-comic", sourceId: "test", work_name: "海辺からの手紙", voiceComicEditions: { [original]: "unknown", [translated]: "translated" } },
  };
}

function installBridge({ supportsVoiceComics = true, enabled = true, offline = false, empty = false, remembered = false, configured = true, staleHistory = false, historyError = false, collected = false } = {}) {
  const work = comic();
  let lastMediaId = remembered ? work.mediaFiles[1].id : null;
  let connection: VoiceComicConnectionSettings = {
    configured, needsSetup: !configured, serviceUrl: configured ? "https://comic.example.test" : "",
  };
  const positions = new Map<string, number>(work.mediaFiles.map((file, index) => [file.path, index === 1 ? 42_000 : 7000]));
  const history = (): LibraryWorkSummary[] => lastMediaId ? [{
    ...work, progress: 0.21, lastPlayedAt: "2026-11-08T00:01:00.000Z",
    ...(staleHistory ? { mediaFiles: [work.mediaFiles[0]], videoCount: 1 } : {}),
    metadataJson: { ...work.metadataJson, voiceComicLastPlayedMediaId: lastMediaId },
  }] : [];
  const invoke = vi.fn(async (channel: string, payload?: unknown): Promise<unknown> => {
    if (channel === channels.settingsGet && payload === "voiceComic.enabled") return enabled;
    if (channel === channels.settingsUpdate && (payload as { key?: string })?.key === "voiceComic.enabled") {
      enabled = (payload as { value: boolean }).value;
      return { ok: true };
    }
    if (channel === channels.voiceComicGetConfig) return {
      configured: connection.configured, sourceId: connection.configured ? "test" : null, serviceUrl: "", hasToken: connection.configured,
    };
    if (channel === channels.voiceComicGetConnection) return connection;
    if (channel === channels.voiceComicGetScanStatus) return idleScan;
    if (channel === channels.voiceComicSetup) {
      connection = { ...connection, configured: true, needsSetup: false, serviceUrl: (payload as { serviceUrl: string }).serviceUrl };
      return { connection };
    }
    if (channel === channels.voiceComicDlsiteTags) return [{ original: "癒し", label: "治愈" }];
    if (channel === channels.voiceComicListWorks) {
      if (offline) throw new Error("backend unavailable");
      return empty ? [] : [work];
    }
    if (channel === channels.voiceComicRecentWorks) {
      if (historyError) throw new Error("history unavailable");
      return history();
    }
    if (channel === channels.voiceComicRememberWork) {
      lastMediaId = (payload as { mediaId: string }).mediaId;
      return { lastPlayedAt: "2026-11-08T00:01:00.000Z" };
    }
    if (channel === channels.playbackGetState) return { positionMs: positions.get(String(payload)) ?? 0 };
    if (channel === channels.playbackSaveState) {
      const state = payload as { filePath: string; positionMs: number };
      positions.set(state.filePath, state.positionMs);
      return { ok: true };
    }
    if (channel === channels.subtitleWindowUpdate) return undefined;
    if (channel === channels.collectionList && collected) return [{ id: 5, name: "周末看", workIds: [work.id] }];
    if (channel === channels.libraryListRoots || channel === channels.libraryListWorks || channel === channels.collectionList || channel === channels.kikoeruAccounts) return [];
    return null;
  });
  window.dlsitePlayer = {
    supportsVoiceComics,
    invoke: invoke as Window["dlsitePlayer"]["invoke"],
    on: vi.fn(() => vi.fn()),
  };
  return { invoke, work, positions };
}

const remoteCatalogChannels = new Set<string>([
  channels.kikoeruConnect, channels.kikoeruListWorks, channels.kikoeruGetWork, channels.kikoeruGetTracks,
  channels.kikoeruAsmrProbe, channels.asmrPlaylistsSync,
  "library:syncRemote", "library:syncKikoeru", channels.libraryScan,
  channels.playbackRememberWork,
]);

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: false });
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: true });
  });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
afterEach(() => { localStorage.clear(); vi.restoreAllMocks(); });

describe("App voice-comic playback", () => {
  async function openDeepComic(mobile: boolean) {
    const { invoke, work } = installBridge();
    window.dlsitePlayer = { ...window.dlsitePlayer, isTauri: true, isMobile: mobile, platform: mobile ? "ios" : "darwin" };
    const original = invoke.getMockImplementation()!;
    let rows = Array.from({ length: 65 }, (_, i) => ({
      ...work, id: "voice-comic:test:work:" + (i + 1), title: "漫画作品" + (i + 1), rjCode: null, metadataJson: {},
    }));
    let status = { ...idleScan, running: true };
    const cursors: (string | null)[] = [];
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    invoke.mockImplementation(async (name, payload) => {
      if (name === channels.voiceComicGetScanStatus) return status;
      if (name === channels.voiceComicListWorks) {
        const request = payload as { mode: string; cursor: string | null; limit: number; ids: string[] };
        if (request.mode === "index") return rows;
        if (request.mode === "selection") return rows.filter(row => request.ids.includes(row.id));
        cursors.push(request.cursor);
        const start = Number(request.cursor);
        const end = start + request.limit;
        if (status.lastCompletedAt && start) await held;
        return { items: rows.slice(start, end), totalCount: rows.length, nextCursor: end < rows.length ? String(end) : null };
      }
      return original(name, payload);
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "音声漫画" }));
    const list = (await screen.findByText("漫画作品1")).closest(".voice-comic-library")!;
    await screen.findByText("正在扫描远程目录…");
    Object.defineProperties(list, { clientHeight: { value: 400 }, scrollHeight: { value: 1500 } });
    list.scrollTop = 1100;
    fireEvent.scroll(list);
    fireEvent.click(await screen.findByText("漫画作品60"));
    const detail = await screen.findByRole("region", { name: "音声漫画详情" });
    async function scan(remove = false) {
      rows = remove ? rows.filter(row => row.title !== "漫画作品60")
        : rows.map(row => row.title === "漫画作品60" ? { ...row, title: "漫画作品60 新标题" } : row);
      status = { ...status, running: false, lastCompletedAt: "2026-12-31T12:00:00.000Z" };
      act(() => { focusManager.setFocused(false); focusManager.setFocused(true); });
      try {
        await waitFor(() => expect(cursors).toEqual([null, "40", null, "40"]));
        // The refreshed first page has arrived, the second is still in flight.
        expect(screen.getByRole("region", { name: "音声漫画详情" })).toBe(detail);
        expect(within(detail).getByRole("heading", { name: "漫画作品60" })).toBeVisible();
      } finally {
        release();
        focusManager.setFocused(undefined);
      }
    }
    return { detail, scan, cursors };
  }

  it.each([false, true])("扫描结束保留第 60 部详情，更新完成后返回原位置（移动端 %s）", async mobile => {
    const { detail, scan, cursors } = await openDeepComic(mobile);
    await scan();
    await within(detail).findByRole("heading", { name: "漫画作品60 新标题" });
    expect(screen.getByRole("region", { name: "音声漫画详情" })).toBe(detail);
    fireEvent.click(within(detail).getByRole("button", { name: "返回音声漫画" }));
    const card = await screen.findByText("漫画作品60 新标题");
    expect(card.closest(".voice-comic-library")!.scrollTop).toBe(1100);
    const search = screen.getByLabelText("搜索音声漫画");
    fireEvent.change(search, { target: { value: "漫画作品12" } });
    // The old grid also contains the target. Wait for the count in this
    // search header without inspecting all of the previous cards on every poll.
    await within(search.closest("header")!).findByText("1 部作品", { selector: '[aria-live="polite"]' });
    expect(screen.getByText("漫画作品12").closest(".voice-comic-library")!.scrollTop).toBe(0);
    fireEvent.change(search, { target: { value: "" } });
    expect(screen.getByText("漫画作品60 新标题").closest(".voice-comic-library")!.scrollTop).toBe(1100);
    expect(cursors).toEqual([null, "40", null, "40"]);
  });

  it("完整目录确认作品已移除时，保留详情并明确提示，不再提供失效版本", async () => {
    const { detail, scan } = await openDeepComic(false);
    await scan(true);
    expect(await within(detail).findByText(/这部作品已不在当前资料库/)).toBeVisible();
    expect(within(detail).queryByRole("button", { name: /^播放/ })).toBeNull();
    fireEvent.click(within(detail).getByRole("button", { name: "返回音声漫画" }));
    await screen.findByText("漫画作品61");
    expect(screen.queryByText("漫画作品60")).toBeNull();
  });

  function pagedComics(mobile: boolean) {
    const { invoke, work } = installBridge();
    window.dlsitePlayer = { ...window.dlsitePlayer, isTauri: true, isMobile: mobile, platform: mobile ? "ios" : "darwin" };
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (name, payload) => {
      if (name === channels.voiceComicListWorks) {
        const request = payload as { mode: string };
        return request.mode === "page" ? { items: [work], totalCount: 1, nextCursor: null } : [work];
      }
      if (name === channels.collectionList) return [{ id: 5, name: "周末看", workIds: [] }];
      if (name === channels.collectionAddWork) return { added: true, collectionId: "newName" in (payload as object) ? 6 : 5 };
      if (name === channels.favoriteList) return [];
      return original(name, payload);
    });
    const { unmount } = render(<App />);
    const open = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "音声漫画" }));
      const card = await screen.findByRole("button", { name: "查看作品 海辺からの手紙" });
      card.closest(".voice-comic-library")!.scrollTop = 340;
      fireEvent.click(card);
      return within(await screen.findByRole("region", { name: "音声漫画详情" }));
    };
    return { invoke, work, open, unmount };
  }

  it.each([false, true])("离线关闭漫画立即写入本地，失败可重试且重连不补写（移动端 %s）", async mobile => {
    const { invoke } = pagedComics(mobile);
    const nav = within(screen.getByLabelText("资料库导航"));
    const tab = { name: "音声漫画" };
    await nav.findByRole("button", tab);
    fireEvent.click(nav.getByRole("button", { name: "设置" }));
    if (mobile) fireEvent.click(await within(screen.getByRole("region", { name: "设置" })).findByRole("button", tab));
    const toggle = () => screen.getByRole("switch", { name: "启用音声漫画" });
    await waitFor(() => expect(toggle()).toBeChecked());
    const original = invoke.getMockImplementation()!;
    let attempts = 0;
    invoke.mockImplementation(async (channel, payload) => {
      if (channel === channels.settingsUpdate && ++attempts === 1) throw new Error("local write failed");
      return original(channel, payload);
    });
    try {
      fireEvent(window, new Event("offline"));
      fireEvent.click(toggle());
      expect(await screen.findByText("音声漫画开关保存失败，请重试。")).toBeVisible();
      expect(toggle()).toBeChecked();
      expect(toggle()).toBeEnabled();
      fireEvent.click(toggle());
      await waitFor(() => expect(toggle()).not.toBeChecked());
      expect(invoke).toHaveBeenCalledWith(channels.settingsUpdate, { key: "voiceComic.enabled", value: false });
      expect(attempts).toBe(2);
      expect(nav.queryByRole("button", tab)).toBeNull();
      expect(screen.queryByText("音声漫画开关保存失败，请重试。")).toBeNull();
      fireEvent.click(nav.getByRole("button", { name: "播放列表" }));
      await act(async () => { fireEvent(window, new Event("online")); });
      expect(nav.getByRole("button", { name: "播放列表" })).toHaveAttribute("aria-current", "page");
      expect(attempts).toBe(2);
    } finally {
      act(() => onlineManager.setOnline(true));
    }
  });

  it.each([false, true])("离线筛选保留原卡片和位置，撤销或关闭标签后重连不读取索引（移动端 %s）", async mobile => {
    const { invoke } = pagedComics(mobile);
    fireEvent.click(await screen.findByRole("button", { name: "音声漫画" }));
    const card = await screen.findByRole("button", { name: "查看作品 海辺からの手紙" });
    const list = card.closest(".voice-comic-library")!;
    list.scrollTop = 318;
    fireEvent.scroll(list);
    try {
      fireEvent(window, new Event("offline"));
      fireEvent.click(screen.getByRole("button", { name: "汉化版" }));
      expect(screen.getByText("暂时显示原列表，联网后自动筛选。")).toBeVisible();
      expect(card).toBeVisible();
      expect(list.scrollTop).toBe(318);
      fireEvent.click(screen.getByRole("button", { name: "全部" }));
      expect(screen.queryByText("等待联网")).toBeNull();
      fireEvent.change(screen.getByLabelText("作品排序"), { target: { value: "name" } });
      fireEvent.change(screen.getByLabelText("搜索音声漫画"), { target: { value: "海" } });
      fireEvent.click(screen.getByRole("button", { name: "取消筛选" }));
      expect(screen.getByLabelText("搜索音声漫画")).toHaveValue("");
      expect(screen.getByLabelText("作品排序")).toHaveValue("catalog");
      fireEvent.click(screen.getByRole("button", { name: "标签" }));
      expect(screen.getByText("网络已断开，联网后自动读取标签。")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "关闭标签筛选" }));
      await act(async () => { fireEvent(window, new Event("online")); });
      expect(invoke.mock.calls.filter(([name]) => name === channels.voiceComicListWorks)).toHaveLength(1);
      expect(card).toBeVisible();
      expect(list.scrollTop).toBe(318);
    } finally {
      act(() => onlineManager.setOnline(true));
    }
  });

  it.each([false, true])("Tauri 漫画详情直接播放指定版本，不提供队列菜单（移动端 %s）", async mobile => {
    const { invoke, work, open, unmount } = pagedComics(mobile);
    const detail = await open();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(detail.queryByRole("radio")).toBeNull();
    expect(detail.getByRole("link", { name: "在 DLsite 打开 RJ01234567" })).toBeVisible();
    expect(invoke).not.toHaveBeenCalledWith(channels.voiceComicRememberWork, expect.anything());
    const play = detail.getByRole("button", { name: /^播放汉化版/ });
    fireEvent.contextMenu(play);
    expect(screen.queryByText("下一首播放")).toBeNull();
    expect(play).not.toHaveAttribute("data-queue-item");
    fireEvent.click(play);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.voiceComicRememberWork,
      { workId: work.id, mediaId: work.mediaFiles[1].id }));
    expect(invoke.mock.calls.filter(([name]) => name === channels.voiceComicRememberWork)).toHaveLength(1);
    fireEvent.click(await screen.findByRole("button", { name: "返回" }));
    const returned = await screen.findByRole("region", { name: "音声漫画详情" });
    expect(within(returned).getByText("上次播放")).toBeVisible();
    unmount();
    await act(async () => {});
  });

  it.each([false, true])("漫画可加到已有或新建列表，不写入播放历史，返回时保留滚动位置（移动端 %s）", async mobile => {
    const { invoke, work, open } = pagedComics(mobile);
    const detail = await open();
    const add = detail.getByRole("button", { name: "添加到 Kuma 播放列表" });
    fireEvent.click(add);
    fireEvent.click(screen.getByRole("button", { name: "加入 周末看" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(invoke).toHaveBeenCalledWith(channels.collectionAddWork, { collectionId: 5, workId: work.id });
    fireEvent.click(add);
    expect(screen.getByRole("button", { name: "已加入 周末看" })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "新列表名称" }), { target: { value: "睡前" } });
    fireEvent.click(screen.getByRole("button", { name: "新建并添加" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(invoke).toHaveBeenCalledWith(channels.collectionAddWork, { newName: "睡前", workId: work.id });
    expect(invoke).not.toHaveBeenCalledWith(channels.voiceComicRememberWork, expect.anything());
    fireEvent.click(detail.getByRole("button", { name: "返回音声漫画" }));
    const card = await screen.findByRole("button", { name: "查看作品 海辺からの手紙" });
    expect(card.closest(".voice-comic-library")!.scrollTop).toBe(340);
    if (!mobile) expect(card).toHaveFocus();
  });

  it.each([false, true])("漫画详情的标签排在播放版本之前，点击后回到全库筛选（移动端 %s）", async mobile => {
    const { open, invoke } = pagedComics(mobile);
    const detail = await open();
    const tags = await detail.findByRole("region", { name: "作品标签" });
    expect(tags).toAppearBefore(detail.getByRole("region", { name: "播放版本" }));
    fireEvent.click(within(tags).getByRole("button", { name: "按标签筛选 治愈" }));
    await screen.findByRole("button", { name: "清除标签筛选 治愈" });
    expect(screen.queryByRole("region", { name: "音声漫画详情" })).toBeNull();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.voiceComicListWorks,
      expect.objectContaining({ mode: "selection", ids: [comic().id] })));
  });

  it.each([true, false])("冷启动直达漫画列表，优先使用本机播放记录 (%s)", async (remembered) => {
    const { invoke, work } = installBridge({ remembered, offline: remembered, collected: true });
    render(<App />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.voiceComicRecentWorks));
    openPlaylist("自建列表");
    const list = await screen.findByRole("button", { name: "周末看" });
    expect(list).toHaveTextContent("周末看1");
    fireEvent.click(list);
    const card = await screen.findByRole("button", { name: "打开作品 海辺からの手紙" });
    expect(invoke).toHaveBeenCalledWith(channels.voiceComicRecentWorks);
    expect(invoke.mock.calls.some(([channel]) => channel === channels.voiceComicListWorks)).toBe(!remembered);
    if (remembered) {
      fireEvent.click(card);
      expect(await screen.findByLabelText("正在播放视频")).toHaveAttribute("src", work.mediaFiles[1].url);
    }
  });

  it.each([true, false])("区分列表内漫画暂不可用和当前库缺失 (%s)", async (offline) => {
    installBridge({ collected: true, offline, empty: true });
    render(<App />);
    openPlaylist("自建列表");
    fireEvent.click(await screen.findByRole("button", { name: "周末看" }));
    expect(await screen.findByText(offline ? /1 部音声漫画暂时无法读取/ : /1 部音声漫画不在当前资料库中/)).toBeVisible();
    expect(screen.queryByText("这个列表还没有作品。")).toBeNull();
  });

  it("关闭漫画后不计入自建列表也不访问漫画接口", async () => {
    const { invoke } = installBridge({ collected: true, enabled: false, remembered: true });
    render(<App />);
    openPlaylist("自建列表");
    const list = await screen.findByRole("button", { name: "周末看" });
    expect(list).toHaveTextContent("周末看0");
    fireEvent.click(list);
    expect(invoke.mock.calls.some(([channel]) => channel.startsWith("voiceComic:"))).toBe(false);
  });

  it("纯漫画列表刷新成员和作品，不触发本地扫描", async () => {
    const { invoke } = installBridge({ collected: true, remembered: true });
    render(<App />);
    openPlaylist("自建列表");
    fireEvent.click(await screen.findByRole("button", { name: "周末看" }));
    await screen.findByRole("button", { name: "打开作品 海辺からの手紙" });
    expect(screen.queryByRole("button", { name: /^来源/ })).toBeNull();
    invoke.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByText("列表已刷新。")).toBeVisible();
    expect(invoke).toHaveBeenCalledWith(channels.collectionList);
    expect(invoke).toHaveBeenCalledWith(channels.libraryListWorks);
    expect(invoke).toHaveBeenCalledWith(channels.voiceComicRecentWorks);
    expect(invoke.mock.calls.some(([channel]) => channel === channels.libraryScan)).toBe(false);
  });

  it("Tauri 列表刷新后首次点播换版漫画，写入历史时不切回旧视频", async () => {
    const { invoke, work } = installBridge({ collected: true });
    window.dlsitePlayer = { ...window.dlsitePlayer, isTauri: true };
    work.id = "voice-comic:test:work:voice-comic:RJ01234567";
    const release = (title: string, digest: string) => {
      const url = `http://127.0.0.1:45678/kuma/${"a".repeat(32)}/${digest.repeat(64)}.${"x".repeat(96)}/file.mp4`;
      work.metadataJson = { ...work.metadataJson, work_name: title };
      work.mediaFiles = [{ ...work.mediaFiles[0], url, sizeBytes: 2000 }];
      work.videoCount = 1;
      return url;
    };
    release("扫描前", "b");
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (name, payload) => {
      if (name !== channels.voiceComicListWorks) return original(name, payload);
      const items = [{ ...work }];
      return (payload as { mode: string }).mode === "page" ? { items, nextCursor: null } : items;
    });
    const { unmount } = render(<App />);
    try {
      openPlaylist("自建列表");
      fireEvent.click(await screen.findByRole("button", { name: "周末看" }));
      await screen.findByRole("button", { name: "打开作品 扫描前" });
      const current = release("扫描后", "c");
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      await screen.findByText("列表已刷新。");
      fireEvent.click(await screen.findByRole("button", { name: "打开作品 扫描后" }));
      const video = await screen.findByLabelText("正在播放视频");
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.voiceComicRememberWork,
        { workId: work.id, mediaId: work.mediaFiles[0].id }));
      fireEvent.click(screen.getByRole("button", { name: "返回" }));
      fireEvent.click(screen.getByRole("button", { name: "播放列表" }));
      const card = await screen.findByRole("button", { name: /打开作品 扫描/ });
      expect(video).toHaveAttribute("src", current);
      expect(card).toHaveAccessibleName("打开作品 扫描后");
      expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
      expect(invoke.mock.calls.filter(([name]) => name === channels.voiceComicRememberWork)).toHaveLength(1);
    } finally {
      unmount();
    }
  });

  it("loads the enabled comic catalog without connecting another server", async () => {
    const { invoke } = installBridge();
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "音声漫画" }));
    expect(await screen.findByRole("button", { name: "查看作品 海辺からの手紙" })).toBeVisible();
    expect(within(screen.getByLabelText("资料库导航")).getByRole("button", { name: "音声漫画" })).toHaveClass("active");
    expect(screen.queryByText(/版本待确认|示例作品/)).toBeNull();
    expect(invoke.mock.calls.filter(([channel]) => remoteCatalogChannels.has(channel))).toEqual([]);
    expect(invoke).toHaveBeenCalledWith(channels.voiceComicGetConfig);
    expect(invoke).toHaveBeenCalledWith(channels.voiceComicListWorks);
  });

  it("音声漫画展开和收起时隐藏字幕入口，并关闭已有的桌面浮窗", async () => {
    const { invoke } = installBridge({ remembered: true });
    const original = invoke.getMockImplementation()!;
    const audio = { ...comic(), id: "local-audio", title: "普通音频", audioCount: 1, videoCount: 0,
      rootPaths: ["/library"], lastPlayedAt: "2026-10-01T00:00:00Z", metadataJson: null,
      mediaFiles: [{ type: "audio", id: "track", path: "/library/1.wav", url: "file:///library/1.wav", relativePath: "1.wav" }] };
    invoke.mockImplementation((name, payload) => name === channels.libraryListWorks
      ? Promise.resolve([audio]) : original(name, payload));
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "打开作品 普通音频" }));
    fireEvent.click(await screen.findByRole("button", { name: "播放音轨 1.wav" }));
    fireEvent.click(await screen.findByRole("button", { name: "桌面字幕浮窗" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.subtitleWindowShow));
    fireEvent.click(screen.getByRole("button", { name: "播放列表" }));
    fireEvent.click(await screen.findByRole("button", { name: "打开作品 海辺からの手紙" }));
    await screen.findByLabelText("正在播放视频");
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.subtitleWindowHide));
    expect(screen.queryByLabelText("桌面字幕浮窗")).toBeNull();
    expect(screen.queryByLabelText("字幕设置")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    await screen.findByLabelText("正在播放视频缩略图");
    expect(screen.queryByLabelText("桌面字幕浮窗")).toBeNull();
    expect(invoke.mock.calls.filter(([name]) => name === channels.subtitleWindowShow)).toHaveLength(1);
  });

  it("沉浸视频错误在全屏容器里显示，可关闭且恢复播放后自动清除", async () => {
    installBridge({ remembered: true });
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "播放列表" }));
    fireEvent.click(await screen.findByRole("button", { name: "打开作品 海辺からの手紙" }));
    const video = await screen.findByLabelText("正在播放视频");
    Object.defineProperty(video, "error", { value: { code: 2 }, configurable: true });
    const stage = within(video.parentElement!);
    fireEvent.error(video);
    expect(await stage.findByRole("alert")).toHaveTextContent("读取文件失败");
    fireEvent.click(stage.getByText(/读取文件失败/));
    expect(stage.queryByRole("alert")).toBeNull();
    fireEvent.error(video);
    expect(stage.getByRole("alert")).toBeVisible();
    fireEvent.playing(video);
    expect(stage.queryByRole("alert")).toBeNull();
  });

  it("plays the selected version in the existing immersive player and restores its unique position", async () => {
    const { invoke, work } = installBridge();
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "音声漫画" }));
    fireEvent.click(await screen.findByRole("button", { name: "查看作品 海辺からの手紙" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("radio", { name: /汉化版/ }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "播放所选版本" }));
    const video = await screen.findByLabelText("正在播放视频") as HTMLVideoElement;
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());
    Object.defineProperty(video, "duration", { configurable: true, value: 200 });
    fireEvent.loadedMetadata(video);
    await waitFor(() => expect(video.currentTime).toBe(42));
    expect(video).toHaveAttribute("src", work.mediaFiles[1].url);
    expect(screen.getByRole("heading", { name: "海辺からの手紙" })).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByLabelText("当前队列位置")).toHaveTextContent("1 / 1");
    expect(within(screen.getByRole("region", { name: "正在播放详情" })).getByRole("button", { name: "下一项" })).toBeDisabled();
    expect(invoke).toHaveBeenCalledWith(channels.playbackGetState, work.mediaFiles[1].path);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.voiceComicRememberWork, { workId: work.id, mediaId: work.mediaFiles[1].id }));
    video.currentTime = 53;
    fireEvent.pause(video);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.playbackSaveState, expect.objectContaining({ filePath: work.mediaFiles[1].path, positionMs: 53_000 })));
    fireEvent.ended(video);
    expect(video).toHaveAttribute("src", work.mediaFiles[1].url);
    expect(screen.getByLabelText("当前队列位置")).toHaveTextContent("1 / 1");
    expect(invoke.mock.calls.filter(([channel]) => remoteCatalogChannels.has(channel))).toEqual([]);
  });

  it("dismisses the recent history warning and shows it again on a new failure", async () => {
    installBridge({ historyError: true });
    render(<App />);
    const recent = () => within(screen.getByLabelText("资料库导航")).getByRole("button", { name: "播放列表" });
    await screen.findByRole("button", { name: "音声漫画" });
    fireEvent.click(recent());
    const warning = "音声漫画最近播放暂时无法读取，请重试。";
    await screen.findByText(warning);
    fireEvent.click(screen.getByText(warning));
    expect(screen.queryByText(warning)).toBeNull();
    fireEvent.click(recent());
    await screen.findByText(warning);
  });

  it("loads independent recent history and resumes the last version without a subtitle category", async () => {
    const { invoke, work } = installBridge({ remembered: true });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "音声漫画" }));
    await screen.findByRole("button", { name: "查看作品 海辺からの手紙" });
    fireEvent.click(within(screen.getByLabelText("资料库导航")).getByRole("button", { name: "播放列表" }));
    const recent = await screen.findByRole("region", { name: "最近播放" });
    const card = await within(recent).findByRole("button", { name: "打开作品 海辺からの手紙" });
    expect(within(recent).queryByText(/有字幕|无字幕/)).toBeNull();
    fireEvent.click(card);
    expect(await screen.findByLabelText("正在播放视频")).toHaveAttribute("src", work.mediaFiles[1].url);
    expect(invoke).toHaveBeenCalledWith(channels.voiceComicRecentWorks);
    expect(invoke).toHaveBeenCalledWith(channels.playbackGetState, work.mediaFiles[1].path);
  });

  it("Tauri 刷新漫画历史后保留同一视频的播放地址和进度，点作品时从暂停处继续", async () => {
    const { invoke, work } = installBridge({ remembered: true });
    window.dlsitePlayer = { ...window.dlsitePlayer, isTauri: true };
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation((name, payload) => name === channels.voiceComicListWorks
      ? Promise.resolve({ items: [], nextCursor: null }) : original(name, payload));
    const route = (digest: string, envelope: string) =>
      `http://127.0.0.1:45678/kuma/${"a".repeat(32)}/${digest.repeat(64)}.${envelope.repeat(96)}/file.mp4`;
    const initial = route("b", "A");
    work.mediaFiles[1].url = initial;
    const { unmount } = render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "打开作品 海辺からの手紙" }));
    const video = await screen.findByLabelText("正在播放视频") as HTMLVideoElement;
    await waitFor(() => expect(video.paused).toBe(false));
    Object.defineProperty(video, "duration", { configurable: true, value: 200 });
    fireEvent.loadedMetadata(video);
    await waitFor(() => expect(video.currentTime).toBe(42));
    video.currentTime = 76;
    video.pause();
    fireEvent.pause(video);
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    const refresh = (title: string, url: string) => {
      work.metadataJson = { ...work.metadataJson, work_name: title };
      work.mediaFiles = [work.mediaFiles[0], { ...work.mediaFiles[1], url }];
      fireEvent.click(screen.getByRole("button", { name: "播放列表" }));
      return screen.findByRole("button", { name: "打开作品 " + title });
    };
    const card = await refresh("重签后", route("b", "B"));
    expect(video).toHaveAttribute("src", initial);
    expect(video.paused).toBe(true);
    fireEvent.click(card);
    await waitFor(() => expect(video.paused).toBe(false));
    expect(video.currentTime).toBe(76);
    expect(video).toHaveAttribute("src", initial);
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.playbackGetState)).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    const changed = route("c", "C");
    await refresh("授权更新", changed);
    await waitFor(() => expect(video).toHaveAttribute("src", changed));
    unmount();
    await act(async () => {});
  });

  it("收起漫画后更新最近播放的选中版本进度，不用重新进入列表", async () => {
    const { invoke } = installBridge({ remembered: true });
    render(<App />);
    await screen.findByRole("button", { name: "音声漫画" });
    fireEvent.click(within(screen.getByLabelText("资料库导航")).getByRole("button", { name: "播放列表" }));
    const card = () => screen.findByRole("button", { name: "打开作品 海辺からの手紙" });
    expect(await card()).toHaveAccessibleDescription("播放进度 21%");
    const reads = () => invoke.mock.calls.filter(([key]) => key === channels.voiceComicRecentWorks).length;
    const before = reads();
    fireEvent.click(await card());
    const video = await screen.findByLabelText("正在播放视频") as HTMLVideoElement;
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());
    Object.defineProperty(video, "duration", { configurable: true, value: 200 });
    fireEvent.loadedMetadata(video);
    await waitFor(() => expect(video.currentTime).toBe(42));
    video.currentTime = 7.68;
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    const returned = await card();
    await waitFor(() => expect(returned).toHaveAccessibleDescription("播放进度 4%"));
    video.currentTime = 116;
    fireEvent.pause(video);
    await waitFor(() => expect(returned).toHaveAccessibleDescription("播放进度 58%"));
    expect(reads()).toBe(before);
  });

  it("keeps offline recent records usable while the remote catalog is unavailable", async () => {
    const { invoke, work } = installBridge({ offline: true, remembered: true });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "音声漫画" }));
    await screen.findByRole("heading", { name: "音声漫画资料库暂不可用" });
    fireEvent.click(within(screen.getByLabelText("资料库导航")).getByRole("button", { name: "播放列表" }));
    fireEvent.click(await screen.findByRole("button", { name: "打开作品 海辺からの手紙" }));
    expect(await screen.findByLabelText("正在播放视频")).toHaveAttribute("src", work.mediaFiles[1].url);
    expect(invoke.mock.calls.filter(([channel]) => remoteCatalogChannels.has(channel))).toEqual([]);
  });

  it("preserves newly scanned versions when an older recent snapshot is loaded", async () => {
    const { work } = installBridge({ remembered: true, staleHistory: true });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "音声漫画" }));
    await screen.findByRole("button", { name: "查看作品 海辺からの手紙" });
    const navigation = within(screen.getByLabelText("资料库导航"));
    fireEvent.click(navigation.getByRole("button", { name: "播放列表" }));
    await screen.findByRole("button", { name: "打开作品 海辺からの手紙" });
    fireEvent.click(navigation.getByRole("button", { name: "音声漫画" }));
    fireEvent.click(await screen.findByRole("button", { name: "查看作品 海辺からの手紙" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getAllByRole("radio")).toHaveLength(2);
    fireEvent.click(dialog.getByRole("radio", { name: /汉化版/ }));
    fireEvent.click(dialog.getByRole("button", { name: "播放所选版本" }));
    expect(await screen.findByLabelText("正在播放视频")).toHaveAttribute("src", work.mediaFiles[1].url);
    expect(screen.queryByText(/暂无可播放的视频版本/)).toBeNull();
  });

  it.each([{ empty: true, configured: true, title: "音声漫画资料库暂无作品" }, { empty: false, configured: false, title: "尚未配置音声漫画资料库" }])("shows a clear state for $title without scans", async ({ title, ...options }) => {
    const { invoke } = installBridge(options);
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "音声漫画" }));
    await screen.findByRole("heading", { name: title });
    expect(invoke.mock.calls.filter(([channel]) => remoteCatalogChannels.has(channel))).toEqual([]);
    expect(screen.queryByText(/示例作品/)).toBeNull();
  });

  it("does not query comic IPC without a supporting desktop bridge", async () => {
    const { invoke } = installBridge({ supportsVoiceComics: false });
    render(<App />);
    expect(screen.queryByRole("button", { name: "音声漫画" })).toBeNull();
    await act(async () => {});
    expect(invoke.mock.calls.some(([channel]) => channel.startsWith("voiceComic:"))).toBe(false);
  });
});

describe("App regular voice-comic integration", () => {
  it("asks the desktop to load official tags only after opening a coded work", async () => {
    const { invoke } = installBridge();
    render(<App />);
    fireEvent.click(await within(screen.getByLabelText("资料库导航")).findByRole("button", { name: "音声漫画" }));
    const work = await screen.findByRole("button", { name: "查看作品 海辺からの手紙" });
    expect(invoke).not.toHaveBeenCalledWith(channels.voiceComicDlsiteTags, expect.anything());
    fireEvent.click(work);
    expect(await within(screen.getByRole("dialog")).findByRole("button", { name: "按标签筛选 治愈" })).toBeVisible();
    expect(invoke).toHaveBeenCalledWith(channels.voiceComicDlsiteTags, "RJ01234567");
  });

  it("resumes persisted comic history and then loads the full catalog from the sidebar", async () => {
    const { invoke, work } = installBridge({ remembered: true });
    render(<App />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.libraryListRoots, { checkReachability: false }));
    expect(invoke).not.toHaveBeenCalledWith(channels.voiceComicGetConfig);
    expect(invoke).not.toHaveBeenCalledWith(channels.voiceComicListWorks);

    const navigation = within(screen.getByLabelText("资料库导航"));
    fireEvent.click(navigation.getByRole("button", { name: "播放列表" }));
    fireEvent.click(await screen.findByRole("button", { name: "打开作品 海辺からの手紙" }));
    expect(await screen.findByLabelText("正在播放视频")).toHaveAttribute("src", work.mediaFiles[1].url);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.voiceComicRememberWork, {
      workId: work.id, mediaId: work.mediaFiles[1].id,
    }));

    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    fireEvent.click(await within(screen.getByLabelText("资料库导航")).findByRole("button", { name: "音声漫画" }));
    fireEvent.click(await screen.findByRole("button", { name: "查看作品 海辺からの手紙" }));
    expect(invoke).toHaveBeenCalledWith(channels.voiceComicGetConfig);
    expect(invoke).toHaveBeenCalledWith(channels.voiceComicListWorks);
    const details = within(screen.getByRole("dialog"));
    expect(details.getAllByRole("radio")).toHaveLength(2);
    fireEvent.click(details.getByRole("radio", { name: /日文原版/ }));
    fireEvent.click(details.getByRole("button", { name: "播放所选版本" }));
    expect(await screen.findByLabelText("正在播放视频")).toHaveAttribute("src", work.mediaFiles[0].url);
  });

  it("opens first-time setup from the regular comic library and loads works after saving", async () => {
    const { invoke } = installBridge({ configured: false });
    render(<App />);
    fireEvent.click(await within(screen.getByLabelText("资料库导航")).findByRole("button", { name: "音声漫画" }));
    expect(await screen.findByRole("heading", { name: "尚未配置音声漫画资料库" })).toBeVisible();
    expect(invoke).toHaveBeenCalledWith(channels.voiceComicGetConfig);
    expect(invoke).not.toHaveBeenCalledWith(channels.voiceComicListWorks);
    expect(invoke).not.toHaveBeenCalledWith(channels.voiceComicGetScanStatus);
    expect(screen.queryByRole("button", { name: "更新作品目录" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "设置远程音声漫画" }));
    const form = within(await screen.findByRole("form", { name: "远程音声漫画连接" }));
    expect(form.getByRole("heading", { name: "音声漫画" })).toBeVisible();
    expect(form.getByLabelText("远程音声漫画服务地址")).toHaveValue("");
    fireEvent.change(form.getByLabelText("远程音声漫画服务地址"), { target: { value: "https://comic.example.test/prefix" } });
    const token = "fixture-comic-token-123456789012345678901234";
    fireEvent.change(form.getByLabelText("远程音声漫画访问密钥"), { target: { value: token } });
    fireEvent.click(form.getByRole("button", { name: "保存并连接远程音声漫画" }));
    expect(await screen.findByRole("region", { name: "音声漫画作品库" })).toBeVisible();
    expect(screen.queryByLabelText("远程音声漫画访问密钥")).toBeNull();
    expect(invoke).toHaveBeenCalledWith(channels.voiceComicSetup, { serviceUrl: "https://comic.example.test/prefix", token });
    expect(await screen.findByRole("button", { name: "查看作品 海辺からの手紙" })).toBeVisible();
  });

  it.each([true, false])("finishes one manual scan and refreshes the selected catalog with window focus %s", async (focused) => {
    const { invoke, work } = installBridge({ empty: true });
    const invokeDefault = invoke.getMockImplementation()!;
    const startedAt = "2026-11-18T02:00:00.000Z";
    let status = idleScan;
    invoke.mockImplementation(async (channel, payload) => {
      if (channel === channels.voiceComicGetScanStatus) return status;
      if (channel === channels.voiceComicStartScan) {
        status = { ...idleScan, running: true, lastStartedAt: startedAt };
        return { accepted: true, status };
      }
      if (channel === channels.voiceComicListWorks && status.lastCompletedAt) return [work];
      return invokeDefault(channel, payload);
    });

    render(<App />);
    fireEvent.click(await within(screen.getByLabelText("资料库导航")).findByRole("button", { name: "音声漫画" }));
    await screen.findByRole("heading", { name: "音声漫画资料库暂无作品" });
    const scanButton = screen.getByRole("button", { name: "更新作品目录" });
    await waitFor(() => expect(scanButton).toBeEnabled());
    expect(invoke).not.toHaveBeenCalledWith(channels.voiceComicStartScan);
    fireEvent.click(scanButton);
    fireEvent.click(scanButton);
    expect(await screen.findByText("正在扫描远程目录…")).toBeVisible();
    expect(scanButton).toBeDisabled();
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.voiceComicStartScan)).toHaveLength(1);

    focusManager.setFocused(focused);
    try {
      status = { ...status, running: false, lastCompletedAt: "2026-11-18T02:00:05.000Z" };
      expect(await screen.findByRole("button", { name: "查看作品 海辺からの手紙" }, { timeout: 4000 })).toBeVisible();
      expect(screen.getByText("远程目录扫描已完成。")).toBeVisible();
      expect(scanButton).toBeEnabled();
      expect(invoke.mock.calls.filter(([channel]) => channel === channels.voiceComicStartScan)).toHaveLength(1);
    } finally { focusManager.setFocused(undefined); }
  });

  it.each([false, true])("keeps an empty NAS scan reversible and requires explicit confirmation (mobile %s)", async (mobile) => {
    const { invoke, work } = installBridge();
    window.dlsitePlayer = { ...window.dlsitePlayer, isTauri: true, isMobile: mobile, platform: mobile ? "ios" : "darwin" };
    const invokeDefault = invoke.getMockImplementation()!;
    const emptyScan = { id: "c".repeat(32), workCount: 9 };
    invoke.mockImplementation(async (channel, payload) => {
      if (channel === channels.voiceComicGetScanStatus) return { ...idleScan, lastError: "/private/nas", emptyScan };
      if (channel === channels.voiceComicStartScan) return { accepted: true, status: { ...idleScan, running: true } };
      if (channel === channels.voiceComicListWorks && (payload as { mode?: string })?.mode === "page") {
        return { items: [work], nextCursor: null, totalCount: 1 };
      }
      return invokeDefault(channel, payload);
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "音声漫画" }));
    expect(await screen.findByText(/未发现作品，已保留原有 9 部作品/)).toBeVisible();
    expect(screen.getByRole("button", { name: "更新作品目录" })).toBeEnabled();
    const clear = screen.getByRole("button", { name: "清空索引…" });
    fireEvent.click(clear);
    const dialog = await screen.findByRole("alertdialog");
    const cancel = within(dialog).getByRole("button", { name: "保留原列表" });
    expect(cancel).toHaveFocus();
    fireEvent.click(cancel);
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.voiceComicStartScan)).toHaveLength(0);
    fireEvent.click(clear);
    fireEvent.click(screen.getByRole("button", { name: "确认清空索引" }));
    expect(await screen.findByText("正在扫描远程目录…")).toBeVisible();
    expect(invoke).toHaveBeenCalledWith(channels.voiceComicStartScan, { confirmEmpty: emptyScan.id });
    expect(screen.queryByRole("button", { name: "清空索引…" })).toBeNull();
  });

  it("resumes monitoring a NAS scan after navigating and preserves the catalog when scanning fails", async () => {
    const { invoke } = installBridge();
    const invokeDefault = invoke.getMockImplementation()!;
    let status: VoiceComicScanStatus = { ...idleScan, running: true, lastStartedAt: "2026-11-18T02:00:00.000Z" };
    invoke.mockImplementation(async (channel, payload) => channel === channels.voiceComicGetScanStatus ? status : invokeDefault(channel, payload));

    render(<App />);
    const nav = within(screen.getByLabelText("资料库导航"));
    fireEvent.click(await nav.findByRole("button", { name: "音声漫画" }));
    expect(await screen.findByText("正在扫描远程目录…")).toBeVisible();
    expect(screen.getByRole("button", { name: "更新作品目录" })).toBeDisabled();
    fireEvent.click(nav.getByRole("button", { name: "设置" }));
    fireEvent.click(await nav.findByRole("button", { name: "音声漫画" }));
    expect(await screen.findByText("正在扫描远程目录…")).toBeVisible();

    status = { ...status, running: false, lastError: "/private/test-directory" };
    expect(await screen.findByText("远程目录扫描未完成，原列表已保留。请检查作品目录后重试。", {}, { timeout: 4000 })).toBeVisible();
    expect(screen.queryByText(/private\/test-directory/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "查看作品 海辺からの手紙" })).toBeVisible();
    expect(screen.getByRole("button", { name: "更新作品目录" })).toBeEnabled();
    expect(invoke).not.toHaveBeenCalledWith(channels.voiceComicStartScan);
  });

  it("restricts only scanning on the remote route and enables it again on LAN", async () => {
    const { invoke, work } = installBridge();
    const invokeDefault = invoke.getMockImplementation()!;
    let status: VoiceComicScanStatus | null = null;
    invoke.mockImplementation(async (channel, payload) =>
      channel === channels.voiceComicGetScanStatus ? status : invokeDefault(channel, payload));

    render(<App />);
    fireEvent.click(await within(screen.getByLabelText("资料库导航")).findByRole("button", { name: "音声漫画" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.voiceComicGetScanStatus));
    await waitFor(() => expect(screen.queryByRole("button", { name: /更新作品目录|扫描远程目录/ })).toBeNull());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看作品 海辺からの手紙" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "播放所选版本" }));
    expect(await screen.findByLabelText("正在播放视频")).toHaveAttribute("src", work.mediaFiles[0].url);
    expect(invoke).not.toHaveBeenCalledWith(channels.voiceComicStartScan);

    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    fireEvent(window, new Event("offline"));
    status = idleScan;
    fireEvent(window, new Event("online"));
    await waitFor(() => expect(screen.getByRole("button", { name: "更新作品目录" })).toBeEnabled());
  });

  it("shows a scan-specific error when the scan status request fails", async () => {
    const { invoke } = installBridge();
    const invokeDefault = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (channel, payload) => {
      if (channel === channels.voiceComicGetScanStatus) throw new Error("backend unavailable");
      return invokeDefault(channel, payload);
    });
    render(<App />);
    fireEvent.click(await within(screen.getByLabelText("资料库导航")).findByRole("button", { name: "音声漫画" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法读取扫描状态");
    expect(screen.getByRole("button", { name: "更新作品目录" })).toBeEnabled();
  });

  it("hides comics and avoids comic IPC until enabled, and stops comic playback when disabled", async () => {
    const { invoke } = installBridge({ enabled: false, remembered: true });
    const app = render(<App />);
    const nav = within(screen.getByLabelText("资料库导航"));
    fireEvent.click(nav.getByRole("button", { name: "播放列表" }));
    expect(nav.queryByRole("button", { name: "音声漫画" })).toBeNull();
    fireEvent.click(nav.getByRole("button", { name: "设置" }));
    const toggle = await screen.findByRole("switch", { name: "启用音声漫画" });
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(screen.queryByRole("form", { name: "远程音声漫画连接" })).toBeNull();
    expect(invoke.mock.calls.some(([channel]) => channel.startsWith("voiceComic:"))).toBe(false);

    fireEvent.click(toggle);
    fireEvent.click(await nav.findByRole("button", { name: "音声漫画" }));
    fireEvent.click(await screen.findByRole("button", { name: "查看作品 海辺からの手紙" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "播放所选版本" }));
    await screen.findByLabelText("正在播放视频");
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    fireEvent.click(nav.getByRole("button", { name: "设置" }));
    fireEvent.click(screen.getByRole("switch", { name: "启用音声漫画" }));
    await waitFor(() => expect(nav.queryByRole("button", { name: "音声漫画" })).toBeNull());
    expect(screen.queryByLabelText("正在播放视频缩略图")).toBeNull();
    fireEvent.click(nav.getByRole("button", { name: "播放列表" }));
    expect(screen.queryByRole("button", { name: "打开作品 海辺からの手紙" })).toBeNull();

    app.unmount();
    invoke.mockClear();
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    await waitFor(() => expect(screen.getByRole("switch", { name: "启用音声漫画" })).toBeEnabled());
    expect(screen.getByRole("switch", { name: "启用音声漫画" })).not.toBeChecked();
    expect(invoke.mock.calls.some(([channel]) => channel.startsWith("voiceComic:"))).toBe(false);
  });
});
