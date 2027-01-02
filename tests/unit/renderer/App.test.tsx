import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../../../src/renderer/App";
import { openLocalLibrary, openPlaylist } from "./openLibrarySection";
import { openOnlineLibrary } from "./openOnlineLibrary";
import { channels } from "../../../src/main/ipc/channels";
import type { KikoeruTrackResult } from "../../../src/shared/kikoeru";
import type { NativeAudio, NativeAudioState } from "../../../src/shared/nativeAudio";
import type { LibraryRootSummary, LibraryWorkSummary } from "../../../src/shared/types";
import { asmrAutoSelectSettingKey } from "../../../src/shared/asmrServers";

vi.mock("../../../src/renderer/components/MediaCacheSettings", () => ({ MediaCacheSettings: () => null }));

type InvokeHandler = (channel: string, payload?: unknown) => unknown | Promise<unknown>;

let nextRootId = 100;

function createKikoeruWork(
  title: string,
  overrides: Partial<LibraryWorkSummary> = {},
): LibraryWorkSummary {
  return {
    id: `kikoeru:root-test:100001:${title}`,
    sourceType: "kikoeru",
    externalId: "RJ01000001",
    rjCode: "RJ01000001",
    workKind: "folder",
    language: "ja",
    creator: null,
    title,
    coverPath: null,
    rootPaths: ["kikoeru:http://kikoeru.local:8888"],
    audioCount: 1,
    imageCount: 0,
    videoCount: 0,
    hasSubtitles: true,
    progress: 0,
    mediaFiles: [],
    subtitleFiles: [],
    metadataJson: {
      kikoeruWorkId: "100001",
      lyric_status: "complete",
      circle: "メタサークル",
      voiceActors: ["声優A"],
      genres: ["ASMR"],
    },
    ...overrides,
  };
}

function createKikoeruTracks(
  overrides: Partial<KikoeruTrackResult> = {},
): KikoeruTrackResult {
  const subtitle = {
    id: "subtitle-1",
    path: "/library/RJ01000001/track.srt",
    relativePath: "track.srt",
    url: "/library/RJ01000001/track.srt",
  };
  return {
    mediaFiles: [
      {
        id: "track-1",
        type: "audio",
        path: "/library/RJ01000001/track.mp3",
        relativePath: "track.mp3",
        url: "http://kikoeru.local:8888/api/tracks/track-1",
      },
    ],
    subtitleFiles: [subtitle],
    audioCount: 1,
    imageCount: 0,
    videoCount: 0,
    hasSubtitles: true,
    ...overrides,
  };
}

function installKikoeruBridge({
  work,
  tracks = createKikoeruTracks(),
  extra,
  serverUrl = "http://kikoeru.local:8888",
}: {
  work: LibraryWorkSummary;
  tracks?: KikoeruTrackResult;
  extra?: InvokeHandler;
  serverUrl?: string;
}) {
  const root: LibraryRootSummary = {
    id: nextRootId++,
    type: "kikoeru",
    path: serverUrl,
    name: "Kikoeru NAS",
    workDirectoryDepth: 1,
    status: "available",
    lastScannedAt: null,
    lastSeenAt: "2026-07-16T00:00:00.000Z",
    lastError: null,
    workCount: 1,
  };

  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    const extraResult = await extra?.(channel, payload);
    if (extraResult !== undefined) return extraResult;

    if (channel === channels.libraryListWorks) return [];
    if (channel === channels.libraryListRoots) return [root];
    if (channel === channels.collectionList) return [];
    if (channel === channels.settingsGet) return serverUrl;
    if (channel === channels.kikoeruConnect) {
      return { root, probe: { version: "0.6.14", online: true, latencyMs: 1 } };
    }
    if (channel === channels.kikoeruListWorks) {
      return {
        items: [work],
        currentPage: 1,
        pageSize: 50,
        totalCount: 1,
        totalPages: 1,
      };
    }
    if (channel === channels.kikoeruGetWork) return work;
    if (channel === channels.kikoeruGetTracks) return tracks;
    return null;
  });

  window.dlsitePlayer = {
    invoke: invoke as Window["dlsitePlayer"]["invoke"],
    on: vi.fn(() => vi.fn()),
  };
  return { invoke, root, tracks };
}

async function openKikoeruWorkDetails(title: string): Promise<void> {
  fireEvent.click(await screen.findByRole("button", { name: `选择作品 ${title}` }));
  await screen.findByRole("region", { name: "作品详情" });
}

async function loadTrackSubtitle(): Promise<void> {
  fireEvent.click(screen.getByRole("tab", { name: "字幕 1" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "加载字幕 track.srt" }));
  });
}

// 字幕浮窗关闭时不再推送 subtitleWindowUpdate（省去播放期间的无谓 IPC）。
// 涉及浮窗同步的用例需先显式打开浮窗。
function openSubtitleOverlayWindow(): void {
  fireEvent.click(screen.getByRole("button", { name: "桌面字幕浮窗", pressed: false }));
}

function openSubtitleSettings() {
  fireEvent.click(screen.getByRole("button", { name: "打开正在播放详情" }));
  fireEvent.click(screen.getByRole("button", { name: "字幕设置" }));
  return within(screen.getByRole("dialog", { name: "字幕设置" }));
}

function installStatefulMediaMocks() {
  const play = vi.mocked(HTMLMediaElement.prototype.play);
  const pause = vi.mocked(HTMLMediaElement.prototype.pause);
  play.mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: false });
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  pause.mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: true });
    this.dispatchEvent(new Event("pause"));
  });
  return { pause, play };
}

function renderLibrary(name: "本机文件" | "Kikoeru" | "ASMR.ONE") {
  const app = render(<App />);
  if (name === "本机文件") openLocalLibrary(name);
  else openOnlineLibrary(name);
  return app;
}

function asmrCatalog() {
  return within(screen.getByRole("region", { name: "ASMR.ONE 作品库" }));
}

describe("App library scanning", () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it.each(["目录", "音轨和旧名复用", "未收到新目录时切歌", "同大小音轨互换", "通知迟于点播"])("本地重扫改名后保持暂停位置、队列和后续选择：%s", async mode => {
    const file = (folder: string, name: string) => ({
      type: "audio" as const, relativePath: name, path: "/music/" + folder + "/" + name,
      url: "file:///music/" + folder + "/" + name,
    });
    const delayed = mode === "未收到新目录时切歌";
    const swap = mode === "同大小音轨互换";
    const late = mode === "通知迟于点播";
    const first = file("A", "a.wav");
    const old = file("A", "b.wav");
    const target = swap ? first : mode === "目录" ? file("B", "b.wav") : file("A", "c.wav");
    const key = (row: typeof first) => "0:audio:" + row.relativePath;
    const card = createKikoeruWork("本地重扫", {
      id: "local:root-1:folder:A", sourceType: "local", rootPaths: ["/music/A"],
      metadataJson: null, filesDeferred: true, audioCount: late ? 3 : 2, hasSubtitles: false,
    });
    let files = late ? [first, old, target] : [first, old];
    let directory: Promise<void> | undefined;
    let finish!: () => void;
    let found!: (card: unknown) => void;
    const save = vi.fn().mockResolvedValue(true);
    const checkpoint = vi.fn().mockResolvedValue({ ok: true });
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === channels.libraryListWorks) return [card];
      if (channel === channels.libraryWorkFiles) {
        await directory;
        return { mediaFiles: files, subtitleFiles: [] };
      }
      if (channel === channels.playbackSaveState) return checkpoint(payload);
      if (channel === channels.collectionList || channel === channels.libraryListRoots) return [];
      return null;
    });
    window.dlsitePlayer = {
      isTauri: true, invoke: invoke as Window["dlsitePlayer"]["invoke"],
      on: (channel, listener) => {
        if (channel === channels.libraryWorkFound) found = listener;
        return () => {};
      },
      queueHistory: { save, forget: vi.fn(), read: async () => ({ scope: "", saved: {
        track: key(delayed ? first : old), repeatMode: "all", manual: [key(old), key(first)],
      } }) },
    };
    vi.mocked(HTMLMediaElement.prototype.load).mockImplementation(function (this: HTMLMediaElement) { this.currentTime = 0; });
    const { play } = installStatefulMediaMocks();
    const { container } = renderLibrary("本机文件");
    fireEvent.click(await screen.findByRole("button", { name: "打开作品 本地重扫" }));
    fireEvent.click(await screen.findByRole("button", { name: delayed ? "播放音轨 a.wav" : "播放音轨 b.wav" }));
    await waitFor(() => expect(save).toHaveBeenCalled());
    const audio = container.querySelector("audio")!;
    Object.defineProperty(audio, "duration", { configurable: true, value: 90 });
    fireEvent.loadedMetadata(audio);
    audio.currentTime = 35;
    fireEvent.timeUpdate(audio);
    if (!swap) await act(async () => audio.pause());
    play.mockClear();
    save.mockClear();
    checkpoint.mockClear();

    if (delayed) directory = new Promise(resolve => { finish = resolve; });
    files = swap ? files.map(row => ({ ...row })) : mode === "目录" ? [file("B", "a.wav"), target] : [first, old, target];
    await act(async () => found([{ ...card, audioCount: files.length, rootPaths: [mode === "目录" ? "/music/B" : "/music/A"],
      localTrackRenames: { [key(old)]: [key(target), target.path],
        ...(swap ? { [key(first)]: [key(old), old.path] } : {}) } }]));
    if (late) {
      await act(async () => {});
      fireEvent.loadedMetadata(audio);
      expect(audio.src).toBe(old.url);
      expect(audio.paused).toBe(true);
      expect(save).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "列表循环，点击切换为单曲循环" }));
      await waitFor(() => expect(save.mock.lastCall?.[2].track).toBe(key(old)));
      return;
    }
    if (delayed) {
      fireEvent.click(screen.getByRole("button", { name: "上一项" }));
      await act(async () => {});
      expect(audio.src).not.toBe(old.url);
      expect(play).not.toHaveBeenCalled();
      await act(async () => finish());
      await waitFor(() => expect(save.mock.lastCall?.[2].track).toBe(key(target)));
      expect(audio.src).toBe(target.url);
      expect(play).toHaveBeenCalledTimes(1);
      return;
    }
    await waitFor(() => expect(audio.src).toBe(target.url));
    fireEvent.durationChange(audio);
    fireEvent.loadedMetadata(audio);
    fireEvent.seeked(audio);
    expect(audio.currentTime).toBe(35);
    if (swap) {
      expect(play).toHaveBeenCalledTimes(1);
      expect(audio.paused).toBe(false);
      expect(checkpoint).toHaveBeenCalledWith({ filePath: target.path, positionMs: 35000, durationMs: 90000 });
      expect(save).not.toHaveBeenCalled();
      return;
    }
    expect(audio.paused).toBe(true);
    expect(play).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(checkpoint).not.toHaveBeenCalled();

    // The decoder's own restore must not save, but a paused user seek must.
    const slider = screen.getByRole("slider", { name: "播放进度" });
    expect(slider).toBeEnabled();
    fireEvent.input(slider, { target: { value: "36.5" } });
    expect(audio.currentTime).toBe(36.5);
    fireEvent.seeked(audio);
    expect(audio.paused).toBe(true);
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(checkpoint).toHaveBeenLastCalledWith({ filePath: target.path, positionMs: 36500, durationMs: 90000 });

    fireEvent.click(screen.getByRole("button", { name: "列表循环，点击切换为单曲循环" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(card.id, "", { track: key(target), repeatMode: "one" }, undefined));
    await act(async () => audio.play());
    fireEvent.playing(audio);
    audio.currentTime = 38;
    await act(async () => audio.pause());
    expect(checkpoint).toHaveBeenLastCalledWith({ filePath: target.path, positionMs: 38000, durationMs: 90000 });
    if (mode !== "目录") {
      fireEvent.click(await screen.findByRole("button", { name: "播放音轨 b.wav" }));
      await waitFor(() => expect(audio.src).toBe(old.url));
      await waitFor(() => expect(save.mock.lastCall?.[2].track).toBe(key(old)));
    }
  });

  it("loads scanned works from the desktop API", async () => {
    const invoke = vi.fn().mockResolvedValue({
      rootPath: "/library",
      cancelled: false,
      unclassifiedPaths: [],
      works: [
        {
          id: "single_file:/library/english-single.mp3",
          sourceType: "single_file",
          externalId: null,
          rjCode: null,
          workKind: "single_file",
          language: "en",
          creator: null,
          title: "local-imported-work",
          coverPath: null,
          audioCount: 1,
          imageCount: 0,
          videoCount: 0,
          hasSubtitles: false,
          progress: 0,
          mediaFiles: [
            {
              type: "audio",
              path: "/library/local-imported-work/track.mp3",
              relativePath: "track.mp3",
              url: "file:///library/local-imported-work/track.mp3",
            },
          ],
          subtitleFiles: [],
        },
      ],
    });
    window.dlsitePlayer = {
      invoke,
      on: vi.fn(),
    };

    render(<App />);

    openLocalLibrary("本机文件");
    fireEvent.click(screen.getByRole("button", { name: /^来源/ }));
    fireEvent.click(screen.getByRole("button", { name: /添加来源/ }));
    fireEvent.click(screen.getByRole("radio", { name: /单部作品/ }));
    fireEvent.click(screen.getByRole("button", { name: "选择文件夹" }));

    await waitFor(() => expect(screen.getByText("local-imported-work")).toBeTruthy());
    expect(invoke).toHaveBeenCalledWith(channels.libraryScan, {
      rootType: "local",
      workDirectoryDepth: 0,
    });
    const message = "已从该来源扫描 1 个作品。";
    expect(await screen.findByText(message)).toBeVisible();
    openPlaylist("最近播放");
    await screen.findByRole("region", { name: "最近播放" });
    expect(screen.queryByText(message)).toBeNull();
  });

  it("按文件名搜索不展开目录，打开时仅读所选作品，切换后忽略迟到的旧目录并支持重试", async () => {
    const cards = ["甲", "乙"].map(title => ({
      ...createKikoeruWork(title), id: "local:" + title, sourceType: "local", rootPaths: ["/library/" + title],
      filesDeferred: true, metadataJson: null, hasSubtitles: true,
    }));
    let finishFirst!: (files: unknown) => void;
    const slow = new Promise(resolve => { finishFirst = resolve; });
    let attempts = 0;
    const files = (name: string) => ({
      mediaFiles: [{ type: "audio", path: "/" + name, url: "file:///" + name, relativePath: name }],
      subtitleFiles: [{ path: "/track.srt", relativePath: "track.srt", url: "file:///track.srt" }],
    });
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === channels.libraryListWorks) return cards;
      if (channel === channels.librarySearchMedia) return (payload as { terms: string[] }).terms[0] === "solo" ? [["local:甲", [[0, null]]]] : [];
      if (channel === channels.libraryWorkFiles) {
        if (payload === "local:甲") return slow;
        if (++attempts === 1) throw new Error("暂时无法读取");
        return files("乙.wav");
      }
      if (channel === channels.settingsGet) return null;
      return [];
    });
    window.dlsitePlayer = { invoke: invoke as Window["dlsitePlayer"]["invoke"], on: () => () => {} };
    renderLibrary("本机文件");
    const open = (title: string) => screen.findByRole("button", { name: "打开作品 " + title });
    await open("乙");
    fireEvent.change(screen.getByLabelText("搜索作品"), { target: { value: "SOLO" } });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.librarySearchMedia, { terms: ["solo"] }));
    expect(await open("甲")).toBeVisible();
    expect(screen.queryByRole("button", { name: "打开作品 乙" })).toBeNull();
    expect(invoke.mock.calls.filter(([name]) => name === channels.libraryWorkFiles)).toHaveLength(0);
    fireEvent.change(screen.getByLabelText("搜索作品"), { target: { value: "" } });
    fireEvent.click(await open("甲"));
    expect(await screen.findByText("正在读取文件…")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "返回作品库" }));
    fireEvent.click(await open("乙"));
    expect(await screen.findByText(/暂时无法读取/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "刷新数据" }));
    expect(await screen.findByRole("button", { name: "播放音轨 乙.wav" })).toBeVisible();
    await act(async () => finishFirst(files("甲.wav")));
    expect(screen.queryByRole("button", { name: "播放音轨 甲.wav" })).toBeNull();
    expect(screen.getByRole("tab", { name: /字幕/ })).toBeVisible();
    expect(invoke.mock.calls.filter(([name]) => name === channels.libraryWorkFiles).map(([,id]) => id))
      .toEqual(["local:甲", "local:乙", "local:乙"]);
  });

  it("本地作品库和最近播放在详情页返回后都保留原来的位置", async () => {
    const cards = Array.from({ length: 45 }, (_, i) => {
      const id = String(i).padStart(2, "0");
      return { ...createKikoeruWork("本地作品" + id), sourceType: "local", id: "local:" + id,
        rootPaths: ["/music/" + id], lastPlayedAt: new Date(500000 - i * 1000).toISOString() };
    });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === channels.libraryListWorks) return cards;
      if (channel === channels.settingsGet) return null;
      return [];
    });
    window.dlsitePlayer = { invoke: invoke as Window["dlsitePlayer"]["invoke"], on: () => () => {} };
    const { container } = render(<App />);
    for (const page of ["本机文件", "最近播放"] as const) {
      if (page === "本机文件") openLocalLibrary(page);
      else openPlaylist(page);
      fireEvent.click(await screen.findByRole("button", { name: "下一页" }));
      container.querySelector(".local-library-body")!.scrollTop = 191;
      fireEvent.click(await screen.findByRole("button", { name: "打开作品 本地作品25" }));
      fireEvent.click(await screen.findByRole("button", { name: "返回作品库" }));
      expect(await screen.findByRole("button", { name: "打开作品 本地作品25" })).toHaveFocus();
      expect(container.querySelector(".local-library-body")!.scrollTop).toBe(191);
    }
  });

  it("shows locally scanned RJ works in the local-folder view", async () => {
    const localRjWork: LibraryWorkSummary = {
      id: "dlsite:RJ01000091",
      sourceType: "dlsite",
      externalId: "RJ01000091",
      rjCode: "RJ01000091",
      workKind: "folder",
      language: "ja",
      creator: null,
      title: "本地 RJ 作品",
      coverPath: null,
      rootPaths: ["/Volumes/Media/音声漫画/RJ01000091-本地作品"],
      audioCount: 1,
      imageCount: 0,
      videoCount: 0,
      hasSubtitles: false,
      progress: 0,
      mediaFiles: [],
      subtitleFiles: [],
      metadataJson: null,
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === channels.libraryListWorks) return [localRjWork];
      if (channel === channels.libraryListRoots || channel === channels.collectionList) return [];
      if (channel === channels.settingsGet) return null;
      if (channel === channels.kikoeruConnect) return null;
      return null;
    });
    window.dlsitePlayer = {
      invoke: invoke as Window["dlsitePlayer"]["invoke"],
      on: vi.fn(() => vi.fn()),
    };

    render(<App />);
    openLocalLibrary("本机文件");

    expect(await screen.findByText("本地 RJ 作品")).toBeTruthy();
  });

  it("清除待同步作品前要求确认且只清理资料库索引", async () => {
    const pendingWork: LibraryWorkSummary = {
      id: "local:root-7:folder:RJ01000091",
      sourceType: "local",
      externalId: "RJ01000091",
      rjCode: "RJ01000091",
      workKind: "folder",
      language: "ja",
      creator: null,
      title: "待同步的本地作品",
      coverPath: null,
      rootPaths: ["/Volumes/音声/RJ01000091"],
      audioCount: 1,
      imageCount: 0,
      videoCount: 0,
      hasSubtitles: false,
      progress: 0,
      mediaFiles: [],
      subtitleFiles: [],
      metadataJson: null,
    };
    const localRoot: LibraryRootSummary = {
      id: 7,
      type: "local",
      path: "/Volumes/音声",
      name: "音声",
      workDirectoryDepth: 1,
      status: "available",
      lastScannedAt: null,
      lastSeenAt: null,
      lastError: null,
      workCount: 1,
    };
    const remotePendingWork: LibraryWorkSummary = {
      ...pendingWork,
      id: "remote:pending",
      title: "远程待同步作品",
      rootPaths: ["http://nas.local:8080/library/RJ01000092"],
      mediaFiles: [{
        type: "audio",
        path: "http://nas.local:8080/library/RJ01000092/track.mp3",
        relativePath: "track.mp3",
        url: "http://nas.local:8080/api/media/track.mp3",
      }],
    };
    let cleared = false;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === channels.libraryListWorks) {
        return cleared ? [remotePendingWork] : [pendingWork, remotePendingWork];
      }
      if (channel === channels.libraryListRoots) {
        return [{ ...localRoot, workCount: cleared ? 0 : 1 }];
      }
      if (channel === channels.collectionList) {
        return [{
          id: 3,
          name: "待处理",
          workIds: [pendingWork.id],
        }];
      }
      if (channel === channels.settingsGet) return localRoot.path;
      if (channel === channels.kikoeruConnect) return null;
      if (channel === channels.libraryClearPendingMetadataWorks) {
        cleared = true;
        return { removed: 1 };
      }
      return null;
    });
    window.dlsitePlayer = {
      invoke: invoke as Window["dlsitePlayer"]["invoke"],
      on: vi.fn(() => vi.fn()),
    };

    render(<App />);
    openLocalLibrary("本机文件");

    await screen.findByRole("button", { name: "清除待同步作品（1）" });
    openPlaylist("自建列表");
    await waitFor(() => expect(screen.getByRole("button", { name: "待处理" })).toHaveTextContent("待处理1 部"));
    openLocalLibrary("本机文件");
    const clearButton = await screen.findByRole("button", { name: "清除待同步作品（1）" });
    clearButton.focus();
    fireEvent.click(clearButton);
    let dialog = screen.getByRole("alertdialog", { name: "清除 1 个待同步作品？" });
    expect(within(dialog).getByText(/不会删除磁盘或 NAS 上的文件/)).toBeTruthy();
    expect(dialog).toHaveTextContent("保留列表归属和播放进度");
    expect(dialog).toHaveAttribute("aria-describedby", "clear-pending-metadata-dialog-description");
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "取消" }));
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(invoke).not.toHaveBeenCalledWith(channels.libraryClearPendingMetadataWorks);
    expect(document.activeElement).toBe(clearButton);

    const rootsCallsBeforeCleanup = invoke.mock.calls.filter(([channel]) => channel === channels.libraryListRoots).length;
    const collectionCallsBeforeCleanup = invoke.mock.calls.filter(([channel]) => channel === channels.collectionList).length;
    fireEvent.click(screen.getByRole("button", { name: "清除待同步作品（1）" }));
    dialog = screen.getByRole("alertdialog", { name: "清除 1 个待同步作品？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "清除作品" }));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.libraryClearPendingMetadataWorks, {
      stableIds: [pendingWork.id],
    }));
    expect(await screen.findByText(/已从资料库索引清除 1 个待同步作品/)).toHaveTextContent(
      "磁盘和 NAS 原文件未删除",
    );
    expect(screen.queryByText("待同步的本地作品")).toBeNull();
    expect(screen.queryByRole("button", { name: /清除待同步作品/ })).toBeNull();
    openPlaylist("自建列表");
    await waitFor(() => expect(screen.getByRole("button", { name: "待处理" })).toHaveTextContent("待处理0 部"));
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.libraryListRoots).length)
      .toBeGreaterThan(rootsCallsBeforeCleanup);
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.collectionList).length)
      .toBeGreaterThan(collectionCallsBeforeCleanup);
    openPlaylist("最近播放");
    const recentRegion = await screen.findByRole("region", { name: "最近播放" });
    expect(within(recentRegion).queryByText("远程待同步作品")).toBeNull();
    expect(screen.queryByRole("button", { name: /清除待同步作品/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "全部作品" })).toBeNull();
  });

  it("清除已成功但界面刷新失败时不会误报为清除失败", async () => {
    const pendingWork: LibraryWorkSummary = {
      id: "local:pending-refresh",
      sourceType: "local",
      externalId: "RJ01000001",
      rjCode: "RJ01000001",
      workKind: "folder",
      language: "ja",
      creator: null,
      title: "刷新失败测试作品",
      coverPath: null,
      rootPaths: ["/library/RJ01000001"],
      audioCount: 1,
      imageCount: 0,
      videoCount: 0,
      hasSubtitles: false,
      progress: 0,
      mediaFiles: [],
      subtitleFiles: [],
      metadataJson: null,
    };
    let cleanupCompleted = false;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === channels.libraryListWorks) {
        if (cleanupCompleted) throw new Error("刷新作品失败");
        return [pendingWork];
      }
      if (channel === channels.libraryListRoots || channel === channels.collectionList) return [];
      if (channel === channels.settingsGet) return "/library";
      if (channel === channels.kikoeruConnect) return null;
      if (channel === channels.libraryClearPendingMetadataWorks) {
        cleanupCompleted = true;
        return { removed: 1 };
      }
      return null;
    });
    window.dlsitePlayer = {
      invoke: invoke as Window["dlsitePlayer"]["invoke"],
      on: vi.fn(() => vi.fn()),
    };

    render(<App />);
    openLocalLibrary("本机文件");
    fireEvent.click(await screen.findByRole("button", { name: "清除待同步作品（1）" }));
    fireEvent.click(screen.getByRole("button", { name: "清除作品" }));

    expect(await screen.findByText(/已从资料库索引清除 1 个待同步作品.*界面刷新未完整完成/)).toBeTruthy();
    expect(screen.queryByText(/清除待同步作品失败/)).toBeNull();
  });

  it("本地 MP4 在底栏和沉浸页往返时不重建、不暂停、不重载也不跳转", async () => {
    localStorage.setItem("playback.seekBackwardSeconds", "7");
    localStorage.setItem("playback.seekForwardSeconds", "12");
    const video = {
      id: "video-1",
      type: "video" as const,
      path: "/library/音声漫画/RJ01000001/movie.mp4",
      relativePath: "movie.mp4",
      url: "file:///library/%E9%9F%B3%E5%A3%B0%E6%BC%AB%E7%94%BB/RJ01000001/movie.mp4",
      matchedSubtitle: {
        id: "subtitle-1",
        path: "/library/音声漫画/RJ01000001/movie.srt",
        relativePath: "movie.srt",
        url: "file:///library/%E9%9F%B3%E5%A3%B0%E6%BC%AB%E7%94%BB/RJ01000001/movie.srt",
      },
    };
    const localVideoWork: LibraryWorkSummary = {
      id: "local:root-7:folder:RJ01000001",
      sourceType: "local",
      externalId: null,
      rjCode: "RJ01000001",
      workKind: "folder",
      language: "unknown",
      creator: null,
      title: "本地视频作品",
      coverPath: null,
      rootPaths: ["/library/音声漫画/RJ01000001"],
      audioCount: 0,
      imageCount: 0,
      videoCount: 1,
      hasSubtitles: true,
      progress: 0,
      mediaFiles: [video],
      subtitleFiles: [video.matchedSubtitle],
      metadataJson: null,
    };
    const localRoot: LibraryRootSummary = {
      id: 7,
      type: "local",
      path: "/library/音声漫画",
      name: "音声漫画",
      workDirectoryDepth: 1,
      status: "available",
      lastScannedAt: null,
      lastSeenAt: null,
      lastError: null,
      workCount: 1,
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === channels.libraryListWorks) return [localVideoWork];
      if (channel === channels.libraryListRoots) return [localRoot];
      if (channel === channels.collectionList) return [];
      if (channel === channels.settingsGet) return localRoot.path;
      if (channel === channels.kikoeruConnect) return null;
      if (channel === channels.playbackGetState) return { positionMs: 0 };
      if (channel === channels.subtitleParse) return [];
      return null;
    });
    window.dlsitePlayer = {
      invoke: invoke as Window["dlsitePlayer"]["invoke"],
      on: vi.fn(() => vi.fn()),
    };
    const { play } = installStatefulMediaMocks();
    play.mockClear();

    renderLibrary("本机文件");

    fireEvent.click(await screen.findByRole("button", { name: "打开作品 本地视频作品" }));
    expect(screen.getByRole("tab", { name: "视频 1" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByLabelText("视频播放器")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "播放第一个视频 movie.mp4" }));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.playbackGetState, video.path));
    await waitFor(() => expect(play).toHaveBeenCalled());
    expect(invoke).toHaveBeenCalledWith(channels.subtitleParse, { path: video.matchedSubtitle.path });
    const workDetailVideo = await screen.findByLabelText("正在播放视频缩略图") as HTMLVideoElement;
    expect(workDetailVideo).toHaveAttribute("src", video.url);
    await waitFor(() => expect(workDetailVideo.paused).toBe(false));
    expect(play.mock.contexts).toEqual([workDetailVideo]);
    expect(document.querySelectorAll("video")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "播放队列" }));
    expect(screen.getByRole("button", { name: "播放队列第 1 项：movie" })).toHaveAttribute("aria-pressed", "true");

    Object.defineProperty(workDetailVideo, "duration", { configurable: true, value: 120 });
    workDetailVideo.currentTime = 20;
    fireEvent.durationChange(workDetailVideo);
    fireEvent.timeUpdate(workDetailVideo);

    fireEvent.click(screen.getByRole("tab", { name: "文件 2" }));
    expect(screen.queryByLabelText("视频播放器")).toBeNull();
    expect(screen.getByLabelText("正在播放视频缩略图")).toBe(workDetailVideo);

    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    await waitFor(() => expect(workDetailVideo.paused).toBe(true));
    expect(screen.getByRole("button", { name: "播放" })).toBeVisible();
    play.mockClear();
    vi.mocked(HTMLMediaElement.prototype.pause).mockClear();
    vi.mocked(HTMLMediaElement.prototype.load).mockClear();

    fireEvent.click(screen.getByRole("button", { name: "打开正在播放详情" }));
    const nowPlaying = await screen.findByRole("region", { name: "正在播放详情" });
    expect(nowPlaying.closest(".app-shell")).toHaveClass("player-immersive");
    expect(screen.queryByLabelText("正在播放视频缩略图")).toBeNull();
    expect(document.querySelectorAll("video")).toHaveLength(1);
    const nowPlayingControls = within(nowPlaying);
    const nowPlayingVideo = nowPlayingControls.getByLabelText("正在播放视频") as HTMLVideoElement;
    expect(nowPlayingVideo).toBe(workDetailVideo);
    await waitFor(() => expect(nowPlayingVideo.currentTime).toBe(20));
    expect(nowPlayingVideo.paused).toBe(true);
    expect(nowPlayingControls.getByRole("button", { name: "播放" })).toBeVisible();
    expect(play).not.toHaveBeenCalled();

    fireEvent.click(nowPlayingControls.getByRole("button", { name: "前进12秒" }));
    expect(nowPlayingVideo.currentTime).toBe(32);
    fireEvent.click(nowPlayingControls.getByRole("button", { name: "后退7秒" }));
    expect(nowPlayingVideo.currentTime).toBe(25);
    fireEvent.keyDown(document, { key: "ArrowRight" });
    expect(nowPlayingVideo.currentTime).toBe(37);
    fireEvent.keyDown(document, { key: "ArrowLeft" });
    expect(nowPlayingVideo.currentTime).toBe(30);
    nowPlayingVideo.currentTime = 115;
    fireEvent.keyDown(document, { key: "ArrowRight" });
    expect(nowPlayingVideo.currentTime).toBe(120);
    nowPlayingVideo.currentTime = 2;
    fireEvent.keyDown(document, { key: "ArrowLeft" });
    expect(nowPlayingVideo.currentTime).toBe(0);
    fireEvent.change(nowPlayingControls.getByLabelText("播放详情进度"), { target: { value: "60" } });
    expect(nowPlayingVideo.currentTime).toBe(60);

    fireEvent.keyDown(document, { key: "Escape" });
    const restoredDetail = await screen.findByRole("region", { name: "作品详情" });
    expect(restoredDetail.closest(".app-shell")).not.toHaveClass("player-immersive");
    const restoredThumbnail = await screen.findByLabelText("正在播放视频缩略图") as HTMLVideoElement;
    expect(restoredThumbnail).toBe(workDetailVideo);
    await waitFor(() => expect(restoredThumbnail.currentTime).toBe(60));
    expect(restoredThumbnail.paused).toBe(true);
    expect(play).not.toHaveBeenCalled();
    expect(document.querySelectorAll("video")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    await waitFor(() => expect(restoredThumbnail.paused).toBe(false));
    expect(play.mock.contexts).toEqual([restoredThumbnail]);
    play.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "打开正在播放详情" }));
    const playingNowPlaying = await screen.findByRole("region", { name: "正在播放详情" });
    const playingNowPlayingControls = within(playingNowPlaying);
    const playingNowPlayingVideo = playingNowPlayingControls.getByLabelText("正在播放视频") as HTMLVideoElement;
    expect(playingNowPlayingVideo).toBe(workDetailVideo);
    await waitFor(() => expect(playingNowPlayingVideo.currentTime).toBe(60));
    await waitFor(() => expect(playingNowPlayingVideo.paused).toBe(false));
    expect(play).not.toHaveBeenCalled();
    // A frame newer than the last timeupdate must not be lost on Back.
    playingNowPlayingVideo.currentTime = 60.187;
    const seek = vi.spyOn(playingNowPlayingVideo, "currentTime", "set");

    fireEvent.click(playingNowPlayingControls.getByRole("button", { name: "返回" }));
    const playingThumbnail = await screen.findByLabelText("正在播放视频缩略图") as HTMLVideoElement;
    expect(playingThumbnail).toBe(workDetailVideo);
    expect(playingThumbnail.currentTime).toBe(60.187);
    expect(playingThumbnail.paused).toBe(false);
    expect(seek).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
    expect(vi.mocked(HTMLMediaElement.prototype.pause).mock.contexts).not.toContain(workDetailVideo);
    expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.playbackGetState)).toHaveLength(1);
    expect(document.querySelectorAll("video")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "返回作品库" }));
    expect(await screen.findByLabelText("正在播放视频缩略图")).toBe(playingThumbnail);
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    expect(await screen.findByLabelText("正在播放视频缩略图")).toBe(playingThumbnail);
    expect(screen.queryByText("未选择媒体")).toBeNull();
    fireEvent.change(screen.getByRole("spinbutton", { name: "后退秒数" }), {
      target: { value: "9" },
    });
    fireEvent.change(screen.getByRole("spinbutton", { name: "前进秒数" }), {
      target: { value: "21" },
    });
    fireEvent.blur(screen.getByLabelText("后退秒数"));
    fireEvent.blur(screen.getByLabelText("前进秒数"));
    expect(localStorage.getItem("playback.seekBackwardSeconds")).toBe("9");
    expect(localStorage.getItem("playback.seekForwardSeconds")).toBe("21");
    expect(screen.getByRole("button", { name: "后退9秒" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "前进21秒" })).toBeTruthy();

    openLocalLibrary("本机文件");
    fireEvent.click(screen.getByRole("button", { name: "打开正在播放详情" }));
    const updatedNowPlaying = await screen.findByRole("region", { name: "正在播放详情" });
    expect(within(updatedNowPlaying).getByRole("button", { name: "后退9秒" })).toBeTruthy();
    expect(within(updatedNowPlaying).getByRole("button", { name: "前进21秒" })).toBeTruthy();

    const activeVideo = within(updatedNowPlaying).getByLabelText("正在播放视频") as HTMLVideoElement;
    await waitFor(() => expect(activeVideo.paused).toBe(false));
    fireEvent.click(within(updatedNowPlaying).getByRole("button", { name: "停止播放" }));
    expect(activeVideo.paused).toBe(true);
    expect(updatedNowPlaying).not.toBeInTheDocument();
    expect(document.querySelector("video")).toBeNull();
    expect(document.querySelector(".player-bar")).not.toBeVisible();
    expect(screen.queryByRole("button", { name: "停止播放" })).toBeNull();
  });

  it.each([[true, false], [false, false], [true, true]])(
    "点击离线 NAS 媒体时先连接再播放，按需读取=%s，文件点播=%s", async (deferred, fromFiles) => {
    const video = {
      type: "video" as const,
      path: "/Volumes/Media/音声漫画/RJ01000001/movie.mp4",
      relativePath: "movie.mp4",
      url: "file:///Volumes/Media/%E9%9F%B3%E5%A3%B0%E6%BC%AB%E7%94%BB/RJ01000001/movie.mp4",
    };
    const videos = (main: typeof video) => [main, ...["extra.mp4", "sub/branch.mp4"].map(relativePath => ({
      ...main, relativePath, path: main.path.replace("movie.mp4", relativePath), url: main.url.replace("movie.mp4", relativePath),
    }))];
    const cachedWork: LibraryWorkSummary = {
      id: "local:root-8:folder:RJ01000001",
      sourceType: "local",
      externalId: null,
      rjCode: "RJ01000001",
      workKind: "folder",
      language: "ja",
      creator: null,
      title: "离线 NAS 视频",
      coverPath: null,
      rootPaths: ["/Volumes/Media/音声漫画/RJ01000001"],
      audioCount: 0,
      imageCount: 0,
      videoCount: 3,
      hasSubtitles: false,
      progress: 0,
      mediaFiles: videos(video),
      subtitleFiles: [],
      metadataJson: null,
    };
    const offlineRoot: LibraryRootSummary = {
      id: 8,
      type: "local",
      path: "/Volumes/Media/音声漫画",
      name: "音声漫画",
      workDirectoryDepth: 1,
      status: "unreachable",
      lastScannedAt: null,
      lastSeenAt: null,
      lastError: "offline",
      workCount: 1,
    };
    const refreshedVideo = {
      ...video,
      path: "/Volumes/Media 1/音声漫画/RJ01000001/movie.mp4",
      url: "file:///Volumes/Media%201/%E9%9F%B3%E5%A3%B0%E6%BC%AB%E7%94%BB/RJ01000001/movie.mp4",
    };
    const refreshedWork = {
      ...cachedWork,
      rootPaths: ["/Volumes/Media 1/音声漫画/RJ01000001"],
      mediaFiles: videos(refreshedVideo),
    };
    const availableRoot = {
      ...offlineRoot,
      path: "/Volumes/Media 1/音声漫画",
      status: "available" as const,
      lastError: null,
    };
    let connected = false;
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      const work = connected ? refreshedWork : cachedWork;
      if (channel === channels.libraryListWorks) return [deferred ? { ...work, filesDeferred: true, mediaFiles: [] } : work];
      if (channel === channels.libraryWorkFiles) return { mediaFiles: work.mediaFiles, subtitleFiles: [] };
      if (channel === channels.libraryListRoots) return [connected ? availableRoot : offlineRoot];
      if (channel === channels.collectionList) return [];
      if (channel === channels.settingsGet) return offlineRoot.path;
      if (channel === channels.kikoeruConnect) return null;
      if (channel === channels.libraryReconnectRoot) {
        const reconnectPayload = payload as { mountUrl?: string } | undefined;
        if (!reconnectPayload?.mountUrl) {
          return {
            connected: false,
            needsConfiguration: true,
            suggestedMountUrl: "smb://nas.local/Media",
            message: "需要确认 NAS 地址",
            root: offlineRoot,
          };
        }
        connected = true;
        return {
          connected: true,
          needsConfiguration: false,
          suggestedMountUrl: null,
          message: "NAS 已自动连接。",
          root: availableRoot,
        };
      }
      if (channel === channels.playbackGetState) return { positionMs: 0 };
      return null;
    });
    window.dlsitePlayer = {
      invoke: invoke as Window["dlsitePlayer"]["invoke"],
      on: vi.fn(() => vi.fn()),
    };
    const { play } = installStatefulMediaMocks();
    play.mockClear();

    render(<App />);
    openLocalLibrary("本机文件");
    fireEvent.click(await screen.findByRole("button", { name: "打开作品 离线 NAS 视频" }));
    if (fromFiles) fireEvent.click(await screen.findByRole("tab", { name: "文件 3" }));
    fireEvent.click(await screen.findByRole("button", {
      name: fromFiles ? "播放视频 movie.mp4" : "播放第一个视频 movie.mp4",
    }));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.libraryReconnectRoot, {
      rootId: 8,
      force: true,
    }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByDisplayValue("smb://nas.local/Media")).toBeTruthy();
    expect(play).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "确定" }));

    await waitFor(() => expect(play).toHaveBeenCalled());
    expect((play.mock.contexts[0] as HTMLVideoElement).src).toContain(
      "/Volumes/Media%201/",
    );
    expect(invoke).toHaveBeenCalledWith(channels.libraryReconnectRoot, {
      rootId: 8,
      mountUrl: "smb://nas.local/Media",
      force: true,
    });
    fireEvent.click(screen.getByRole("button", { name: "播放队列" }));
    expect(screen.getAllByRole("button", { name: /^播放队列第/ })).toHaveLength(fromFiles ? 2 : 3);
    if (fromFiles) {
      fireEvent.click(screen.getByRole("button", { name: "播放队列第 1 项：extra" }));
      await waitFor(() => expect(document.querySelector("video")?.src).toContain("/Volumes/Media%201/"));
      expect(document.querySelector("video")?.src).toContain("extra.mp4");
    }
  });

  it("shows live scan progress while a library scan is pending", async () => {
    let progressListener: ((payload: unknown) => void) | null = null;
    let workFoundListener: ((payload: unknown) => void) | null = null;
    let metadataListener: ((payload: unknown) => void) | null = null;
    const invokeSpy = vi.fn();
    const invoke: Window["dlsitePlayer"]["invoke"] = <T,>() => {
      invokeSpy();
      return new Promise<T>(() => {
        // Keep the scan pending so the progress state remains visible.
      });
    };
    const on = vi.fn((channel: string, listener: (payload: unknown) => void) => {
      if (channel === channels.libraryScanProgress) {
        progressListener = listener;
      }
      if (channel === channels.libraryWorkFound) {
        workFoundListener = listener;
      }
      if (channel === channels.libraryMetadataUpdated) metadataListener = listener;
      return vi.fn();
    });
    window.dlsitePlayer = { invoke, on };

    render(<App />);

    openLocalLibrary("本机文件");
    fireEvent.click(screen.getByRole("button", { name: /^来源/ }));
    fireEvent.click(screen.getByRole("button", { name: /添加来源/ }));
    fireEvent.click(screen.getByRole("button", { name: "选择文件夹" }));
    expect(await screen.findByText("请选择资料库目录...")).toBeTruthy();

    act(() => {
      progressListener?.({
        phase: "scanning",
        rootPath: "/library",
        visitedDirectories: 4,
        visitedFiles: 128,
        worksFound: 12,
        unclassifiedPaths: 3,
        currentPath: "/library/RJ01000001",
      });
    });

    await waitFor(() => expect(screen.getByText("正在扫描：已检查 4 个目录 / 128 个文件，发现 12 个作品。")).toBeTruthy());
    expect(screen.getByRole("progressbar")).toBeTruthy();

    act(() => {
      workFoundListener?.({
        id: "generic_folder:/library/streamed-work",
        sourceType: "generic_folder",
        externalId: "streamed-work",
        rjCode: null,
        workKind: "folder",
        language: "ja",
        creator: null,
        title: "流式作品",
        coverPath: null,
        audioCount: 1,
        imageCount: 0,
        videoCount: 0,
        hasSubtitles: false,
        progress: 0,
        mediaFiles: [],
        subtitleFiles: [],
      });
    });

    await waitFor(() => expect(screen.getByText("流式作品")).toBeTruthy());
    act(() => {
      metadataListener?.({
        id: "generic_folder:/library/streamed-work", title: "已同步标题", metadataJson: { circle: "新社团" },
      });
    });
    expect(await screen.findByText("已同步标题")).toBeTruthy();
    expect(screen.queryByText("流式作品")).toBeNull();
    const card = (id: string, title: string) => ({
      id, title, sourceType: "local", workKind: "folder", language: "zh", metadataJson: null,
      mediaFiles: [], subtitleFiles: [], audioCount: 1, videoCount: 0, imageCount: 0,
    });
    act(() => {
      workFoundListener?.([null, card("new:1", "旧标题"), card("new:2", "第二部"), card("new:1", "最新标题")]);
      metadataListener?.({ id: "new:2", title: "第二部·已同步", metadataJson: { circle: "新社团" } });
    });
    expect(screen.queryByText("旧标题")).toBeNull();
    expect(screen.getByText("最新标题")).toBeVisible();
    expect(screen.getByText("第二部·已同步")).toBeVisible();
    expect(screen.getByText("已同步标题")).toBeVisible();
  });

  it("扫描 NAS 失败时保留缓存作品并清理底层调用错误前缀", async () => {
    let progressListener: ((payload: unknown) => void) | null = null;
    let rejectScan!: (reason: unknown) => void;
    const cachedWork: LibraryWorkSummary = {
      id: "local:root-8:folder:cached-work",
      sourceType: "local",
      externalId: "cached-work",
      rjCode: null,
      workKind: "folder",
      language: "ja",
      creator: null,
      title: "NAS 缓存作品",
      coverPath: null,
      rootPaths: ["/Volumes/Media/音声漫画/cached-work"],
      audioCount: 0,
      imageCount: 0,
      videoCount: 1,
      hasSubtitles: false,
      progress: 0,
      mediaFiles: [],
      subtitleFiles: [],
      metadataJson: null,
    };
    const root: LibraryRootSummary = {
      id: 8,
      type: "local",
      path: "/Volumes/Media/音声漫画",
      name: "音声漫画",
      workDirectoryDepth: 1,
      status: "available",
      lastScannedAt: null,
      lastSeenAt: null,
      lastError: null,
      workCount: 1,
    };
    const invoke = vi.fn((channel: string) => {
      if (channel === channels.libraryListWorks) return Promise.resolve([cachedWork]);
      if (channel === channels.libraryListRoots) return Promise.resolve([root]);
      if (channel === channels.collectionList) return Promise.resolve([]);
      if (channel === channels.settingsGet) return Promise.resolve(root.path);
      if (channel === channels.kikoeruConnect) return Promise.resolve(null);
      if (channel === channels.libraryScan) {
        return new Promise((_resolve, reject) => { rejectScan = reject; });
      }
      return Promise.resolve(null);
    });
    window.dlsitePlayer = {
      invoke: invoke as Window["dlsitePlayer"]["invoke"],
      on: vi.fn((channel: string, listener: (payload: unknown) => void) => {
        if (channel === channels.libraryScanProgress) progressListener = listener;
        return vi.fn();
      }),
    };

    render(<App />);
    openLocalLibrary("本机文件");
    expect(await screen.findByText("NAS 缓存作品")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    act(() => {
      progressListener?.({
        phase: "started",
        rootPath: root.path,
        visitedDirectories: 0,
        visitedFiles: 0,
        worksFound: 0,
        unclassifiedPaths: 0,
        currentPath: root.path,
      });
    });
    expect(screen.getByText("NAS 缓存作品")).toBeTruthy();

    act(() => {
      rejectScan(new Error(
        "Error invoking remote method 'library:scan': Error: 扫描未完整完成，已保留原有资料库索引。",
      ));
    });

    expect(await screen.findByText("扫描未完整完成，已保留原有资料库索引。")).toBeTruthy();
    expect(screen.getByText("NAS 缓存作品")).toBeTruthy();
    expect(screen.queryByText(/Error invoking remote method/)).toBeNull();
  });

  it("后台重连不锁定来源，停止等到扫描退出，随即允许重扫并忽略旧批次", async () => {
    const root = { id: 42, type: "local", name: "NAS", path: "/Volumes/NAS", workDirectoryDepth: 1,
      status: "unreachable", workCount: 0 };
    let progress!: (payload: unknown) => void;
    let finish!: (value: unknown) => void;
    let reconnect!: (value: unknown) => void;
    const invoke = vi.fn(async (channel: string, _payload?: unknown) => {
      if (channel === channels.libraryListRoots) return [root];
      if (channel === channels.libraryReconnectRoot) return new Promise(resolve => { reconnect = resolve; });
      if (channel === channels.libraryScan) return new Promise(resolve => { finish = resolve; });
      return [];
    });
    window.dlsitePlayer = {
      invoke: invoke as Window["dlsitePlayer"]["invoke"],
      on: (channel, listener) => {
        if (channel === channels.libraryScanProgress) progress = listener;
        return () => {};
      },
    };
    const report = (phase: string, batch: number) => act(() => {
      progress({ batch, phase, rootPath: root.path, visitedDirectories: 0, visitedFiles: 0, worksFound: 0, unclassifiedPaths: 0 });
    });
    renderLibrary("本机文件");
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.libraryReconnectRoot, { rootId: 42 }));
    fireEvent.click(screen.getByRole("button", { name: /^来源/ }));
    const refresh = () => screen.getByRole("button", { name: "刷新 NAS" });
    fireEvent.click(refresh());
    expect(screen.queryByRole("button", { name: "停止" })).toBeNull();
    report("started", 18);
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(invoke).toHaveBeenCalledWith(channels.libraryScanStop, { batch: 18 });
    report("completed", 18);
    expect(screen.getByText("正在停止扫描…")).toBeVisible();
    expect(screen.getByRole("button", { name: "刷新" })).toBeDisabled();
    const before = invoke.mock.calls.filter(([channel]) => channel === channels.libraryListWorks).length;
    await act(async () => finish({ cancelled: false, stopped: true, rootPath: null, works: [] }));
    expect(screen.getByText("扫描已停止，已保留原有资料库索引。")).toBeVisible();
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.libraryListWorks)).toHaveLength(before);
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.libraryScan)).toHaveLength(2);
    report("started", 18);
    expect(screen.queryByRole("button", { name: "停止" })).toBeNull();
    report("started", 19);
    await act(async () => reconnect({ connected: false, message: "后台重连超时", root }));
    expect(screen.queryByText("后台重连超时")).toBeNull();
    expect(screen.getByRole("button", { name: "停止" })).toBeEnabled();
    report("completed", 19);
    expect(screen.getByText("正在更新资料库…")).toBeVisible();
    await act(async () => finish({ cancelled: false, rootPath: root.path, works: [] }));
    expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled();
  });

  it.each(["全部完成", "首个失败", "停止"])("本地刷新逐项扫描所有来源，保留各自深度并响应%s", async (mode) => {
    const roots: LibraryRootSummary[] = [0, 1, 2].map((id) => ({
      id, name: `来源 ${id}`, path: `/library/${id}`, type: "local", workDirectoryDepth: id === 0 ? 0 : 1,
      status: id === 2 ? "removed" : "available", lastScannedAt: null, lastSeenAt: null, lastError: null, workCount: 0,
    }));
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const scans: unknown[] = [];
    let progress!: (payload: unknown) => void;
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === channels.libraryListRoots) return roots;
      if (channel === channels.libraryScan) {
        scans.push(payload);
        if (scans.length === 1) {
          await pending;
          if (mode === "首个失败") throw new Error("读取失败");
        }
        return { rootPath: roots[scans.length - 1].path, cancelled: false, works: [], unclassifiedPaths: [] };
      }
      return [];
    });
    window.dlsitePlayer = {
      invoke: invoke as Window["dlsitePlayer"]["invoke"],
      on: (channel, listener) => {
        if (channel === channels.libraryScanProgress) progress = listener;
        return () => {};
      },
    };
    renderLibrary("本机文件");
    fireEvent.click(await screen.findByRole("button", { name: "刷新" }));
    expect(scans).toEqual([{ rootPath: roots[0].path, rootType: "local", workDirectoryDepth: 0 }]);
    if (mode === "停止") {
      act(() => progress({ phase: "started", batch: 1, rootPath: roots[0].path, visitedDirectories: 0,
        visitedFiles: 0, worksFound: 0, unclassifiedPaths: 0 }));
      fireEvent.click(screen.getByRole("button", { name: "停止" }));
      expect(screen.getByRole("button", { name: "刷新" })).toBeDisabled();
      expect(invoke).toHaveBeenCalledWith(channels.libraryScanStop, { batch: 1 });
    }
    await act(async () => { finish(); await pending; });
    await waitFor(() => expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled());
    if (mode === "停止") expect(scans).toHaveLength(1);
    else {
      expect(scans).toHaveLength(2);
      expect(scans[1]).toEqual({ rootPath: roots[1].path, rootType: "local", workDirectoryDepth: 1 });
    }
    if (mode === "首个失败") expect(screen.getByText(/读取失败/)).toBeVisible();
  });

  it("重新扫描时沿用来源保存的主资料库设置", async () => {
    const root: LibraryRootSummary = {
      id: nextRootId++,
      type: "local",
      path: "/library/master",
      name: "主资料库",
      workDirectoryDepth: 1,
      status: "available",
      lastScannedAt: null,
      lastSeenAt: null,
      lastError: null,
      workCount: 0,
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === channels.libraryListRoots) return [root];
      if (channel === channels.libraryListWorks || channel === channels.collectionList) return [];
      if (channel === channels.settingsGet) return root.path;
      if (channel === channels.kikoeruConnect) return null;
      if (channel === channels.libraryScan) {
        return { rootPath: root.path, cancelled: false, works: [], unclassifiedPaths: [] };
      }
      return null;
    });
    window.dlsitePlayer = {
      invoke: invoke as Window["dlsitePlayer"]["invoke"],
      on: vi.fn(() => vi.fn()),
    };

    render(<App />);

    openLocalLibrary("本机文件");
    fireEvent.click(await screen.findByRole("button", { name: /^来源/ }));
    fireEvent.click(screen.getByRole("button", { name: "刷新 主资料库" }));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.libraryScan, {
      rootPath: root.path,
      rootType: "local",
      workDirectoryDepth: 1,
    }));
  });

  it("loads cached works from the desktop API on startup", async () => {
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === channels.libraryListWorks) {
        return [
          {
            id: "generic_folder:Local Folder",
            sourceType: "generic_folder",
            externalId: "Local Folder",
            rjCode: null,
            workKind: "folder",
            language: "unknown",
            creator: null,
            title: "普通缓存作品",
            coverPath: null,
            audioCount: 1,
            imageCount: 0,
            videoCount: 0,
            hasSubtitles: false,
            progress: 0,
            mediaFiles: [],
            subtitleFiles: [],
          },
        ];
      }
      if (channel === channels.settingsGet) {
        return "/library";
      }
      return null;
    });
    window.dlsitePlayer = {
      invoke,
      on: vi.fn(() => vi.fn()),
    };

    renderLibrary("本机文件");

    await waitFor(() => expect(screen.getByText("普通缓存作品")).toBeTruthy());
    expect(invoke).toHaveBeenCalledWith(channels.libraryListWorks);
  });

  it("separates local folder works from Kikoeru and loads tracks only on demand", async () => {
    const kikoeruWork = createKikoeruWork("RJ目录作品");
    const { invoke, root } = installKikoeruBridge({ work: kikoeruWork });
    invoke.mockImplementation(async (channel: string) => {
      if (channel === channels.libraryListWorks) {
        return [
          {
            id: "generic_folder:Local Folder",
            sourceType: "generic_folder",
            externalId: "Local Folder",
            rjCode: null,
            workKind: "folder",
            language: "unknown",
            creator: null,
            title: "普通文件夹作品",
            coverPath: null,
            audioCount: 1,
            imageCount: 0,
            videoCount: 0,
            hasSubtitles: false,
            progress: 0,
            mediaFiles: [],
            subtitleFiles: [],
          },
        ];
      }
      if (channel === channels.libraryListRoots) return [root];
      if (channel === channels.collectionList) return [];
      if (channel === channels.settingsGet) {
        return "/library";
      }
      if (channel === channels.kikoeruListWorks) {
        return { items: [kikoeruWork], currentPage: 1, pageSize: 50, totalCount: 1, totalPages: 1 };
      }
      if (channel === channels.kikoeruGetWork) return kikoeruWork;
      if (channel === channels.kikoeruGetTracks) return createKikoeruTracks();
      return null;
    });

    renderLibrary("Kikoeru");

    await screen.findByRole("button", { name: "选择作品 RJ目录作品" });
    expect(invoke.mock.calls.some(([channel]) => channel === channels.kikoeruGetTracks)).toBe(false);

    openLocalLibrary("本机文件");
    await waitFor(() => expect(screen.getByText("普通文件夹作品")).toBeTruthy());
    expect(screen.queryByRole("group", { name: "本地内容" })).toBeNull();
    expect(screen.queryByText("RJ目录作品")).toBeNull();

    fireEvent.click(within(screen.getByLabelText("资料库导航")).getByRole("button", { name: "在线库" }));

    expect(await screen.findByRole("button", { name: "选择作品 RJ目录作品" })).toBeTruthy();
    expect(screen.queryByText("普通文件夹作品")).toBeNull();

    await openKikoeruWorkDetails("RJ目录作品");
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(channels.kikoeruGetTracks, { rootId: root.id, workId: "100001" }),
    );
  });

  it("定位期间原作品目录加载完成，返回时复用该目录，不重复请求", async () => {
    const playing = createKikoeruWork("海岸");
    const browsing = createKikoeruWork("星夜", {
      id: "kikoeru:root-test:100002", metadataJson: { kikoeruWorkId: "100002" },
    });
    let finish!: (tracks: KikoeruTrackResult) => void;
    const pending = new Promise<KikoeruTrackResult>(resolve => { finish = resolve; });
    const { invoke, tracks } = installKikoeruBridge({ work: playing, extra: (channel, payload) => {
      if (channel === channels.kikoeruListWorks) {
        return { items: [playing, browsing], currentPage: 1, pageSize: 40, totalCount: 2, totalPages: 1 };
      }
      if ((payload as { workId?: string })?.workId !== "100002") return;
      if (channel === channels.kikoeruGetWork) return browsing;
      if (channel === channels.kikoeruGetTracks) return pending;
    } });
    Object.assign(window.dlsitePlayer, { isTauri: true, isMobile: true, platform: "ios" });
    installStatefulMediaMocks();
    renderLibrary("Kikoeru");
    const tap = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
    await tap("播放作品 海岸");
    await screen.findByRole("button", { name: "打开正在播放详情" });
    await openKikoeruWorkDetails("星夜");
    await tap("打开正在播放详情");
    await tap("定位当前音轨");
    await tap("刷新数据");
    await act(async () => {
      finish(createKikoeruTracks({ mediaFiles: [{ ...tracks.mediaFiles[0], relativePath: "夜雨.mp3" }] }));
      await pending;
    });
    await tap("返回上一部作品");
    expect(await screen.findByRole("button", { name: "播放音轨 夜雨.mp3" })).toBeVisible();
    expect(invoke.mock.calls.filter(([c, data]) => c === channels.kikoeruGetTracks &&
      (data as { workId: string }).workId === "100002")).toHaveLength(1);
  });

  it("refreshes Kikoeru files with additions, removals, and a genuinely empty directory", async () => {
    const work = createKikoeruWork("目录增删刷新验收");
    let serverTracks = createKikoeruTracks({ subtitleFiles: [], hasSubtitles: false });
    installKikoeruBridge({
      work,
      extra: async (channel) => channel === channels.kikoeruGetTracks ? serverTracks : undefined,
    });
    renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    const detail = within(screen.getByRole("region", { name: "作品详情" }));
    expect(detail.queryByRole("button", { name: "同步元数据" })).toBeNull();
    await detail.findByRole("button", { name: "播放音轨 track.mp3" });
    fireEvent.click(detail.getByRole("tab", { name: "音轨 1" }));

    const replacement = {
      ...serverTracks.mediaFiles[0], id: "replacement-track", relativePath: "replacement.mp3",
      path: "/library/RJ01000001/replacement.mp3", url: "http://kikoeru.local:8888/api/tracks/replacement-track",
    };
    serverTracks = createKikoeruTracks({ mediaFiles: [replacement], subtitleFiles: [], hasSubtitles: false });
    fireEvent.click(detail.getByRole("button", { name: "刷新数据" }));
    await detail.findByRole("button", { name: "播放音轨 replacement.mp3" });
    expect(detail.queryByRole("button", { name: "播放音轨 track.mp3" })).toBeNull();
    await waitFor(() => expect(detail.getByRole("button", { name: "刷新数据" })).toBeEnabled());

    serverTracks = createKikoeruTracks({
      mediaFiles: [], subtitleFiles: [], audioCount: 0, imageCount: 0, videoCount: 0, hasSubtitles: false,
    });
    fireEvent.click(detail.getByRole("button", { name: "刷新数据" }));
    await detail.findByText("未发现媒体文件。");
    expect(detail.queryByRole("button", { name: /^播放音轨 / })).toBeNull();
    expect(detail.queryByRole("tablist")).toBeNull();
    expect(detail.queryByRole("alert")).toBeNull();
  });

  it("keeps the old Kikoeru directory on refresh failure and supports retry with a stable disabled button", async () => {
    const work = createKikoeruWork("目录刷新重试验收");
    const originalTracks = createKikoeruTracks({ subtitleFiles: [], hasSubtitles: false });
    const refreshedTracks = createKikoeruTracks({
      mediaFiles: [{ ...originalTracks.mediaFiles[0], id: "recovered-track", relativePath: "recovered.mp3", path: "/library/RJ01000001/recovered.mp3", url: "http://kikoeru.local:8888/api/tracks/recovered-track" }],
      subtitleFiles: [], hasSubtitles: false,
    });
    let shouldFail = false;
    let recovered = false;
    let failPending: ((error: Error) => void) | null = null;
    let pendingFailureStarted = false;
    installKikoeruBridge({
      work,
      extra: async (channel) => {
        if (channel !== channels.kikoeruGetTracks) return undefined;
        if (shouldFail) {
          if (pendingFailureStarted) throw new Error("目录刷新测试：连接暂时断开");
          pendingFailureStarted = true;
          return new Promise<KikoeruTrackResult>((_resolve, reject) => { failPending = reject; });
        }
        return recovered ? refreshedTracks : originalTracks;
      },
    });
    renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    const detail = within(screen.getByRole("region", { name: "作品详情" }));
    await detail.findByRole("button", { name: "播放音轨 track.mp3" });
    shouldFail = true;
    const refreshButton = detail.getByRole("button", { name: "刷新数据" });
    const icon = refreshButton.querySelector("svg")!;
    fireEvent.click(refreshButton);
    await waitFor(() => expect(failPending).not.toBeNull());
    expect(refreshButton).toBeDisabled();
    expect(refreshButton).toHaveAccessibleName("刷新数据");
    expect(refreshButton).toHaveAttribute("aria-busy", "true");
    expect(refreshButton).toContainElement(icon);
    fireEvent.animationIteration(icon);
    expect(icon.parentElement).toHaveClass("work-detail-spin");
    expect(detail.getByRole("button", { name: "播放音轨 track.mp3" })).toBeVisible();
    await act(async () => { failPending!(new Error("目录刷新测试：连接暂时断开")); });
    await waitFor(() => expect(detail.getByRole("alert")).toHaveTextContent("连接暂时断开"), { timeout: 5000 });
    expect(detail.getByRole("button", { name: "播放音轨 track.mp3" })).toBeVisible();
    expect(refreshButton).toBeEnabled();
    expect(refreshButton).toHaveAttribute("aria-busy", "false");
    expect(icon.parentElement).toHaveClass("work-detail-spin");
    fireEvent.animationIteration(icon);
    expect(icon.parentElement).not.toHaveClass("work-detail-spin");

    shouldFail = false;
    recovered = true;
    fireEvent.click(refreshButton);
    await detail.findByRole("button", { name: "播放音轨 recovered.mp3" });
    expect(detail.queryByRole("button", { name: "播放音轨 track.mp3" })).toBeNull();
    await waitFor(() => expect(detail.queryByRole("alert")).toBeNull());
    expect(refreshButton).toBeEnabled();
  });

  it.each(["darwin", "win32"])("%s 桌面只走 WebView，首次授权失败后换签能用新链接重新解析", async platform => {
    const work = createKikoeruWork("换签重试");
    let version = 1;
    const getUrl = () => "http://kikoeru.local:8888/api/media/a?v=" + version;
    const {invoke} = installKikoeruBridge({ work,extra: (channel,payload) => {
      if (channel === channels.kikoeruGetTracks) return createKikoeruTracks({
        mediaFiles: [{...createKikoeruTracks().mediaFiles[0],url:getUrl(),path:getUrl()}],
      });
      if (channel === channels.mediaCacheResolve) {
        if ((payload as {url:string}).url.endsWith("v=1")) throw new Error("expired");
        return "http://127.0.0.1:12400/kuma/fake/renewed.mp3";
      }
    }});
    // Even a stale host capability must not change the desktop transport.
    const nativeAudio = { command: vi.fn(async () => null), onState: vi.fn(() => () => {}) };
    Object.assign(window.dlsitePlayer,{platform,isMobile:false,isTauri:true,supportsMediaCache:true,nativeAudio});
    const {container} = renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    const detail = within(screen.getByRole("region",{name:"作品详情"}));
    fireEvent.click(await detail.findByRole("button",{name:"播放音轨 track.mp3"}));
    await screen.findByText(/无法获取播放地址/);
    version++;
    fireEvent.click(detail.getByRole("button",{name:"刷新数据"}));
    await waitFor(() => expect(container.querySelector("audio")?.src).toContain("renewed.mp3"));
    expect(invoke).toHaveBeenCalledWith(channels.mediaCacheResolve,expect.objectContaining({url:getUrl()}));
    expect(nativeAudio.command).not.toHaveBeenCalled();
    expect(nativeAudio.onState).not.toHaveBeenCalled();
  });

  it("暂停交接后在网页续播，原地址过期时从网页最新进度重试新地址", async () => {
    const work = createKikoeruWork("系统交接换签");
    let version = 1;
    let resolveRetry!: (url: string) => void;
    const { invoke } = installKikoeruBridge({ work, extra: (channel) => {
      if (channel === channels.kikoeruGetTracks) {
        const url = "http://kikoeru.local:8888/api/media/a?v=" + version;
        return createKikoeruTracks({ mediaFiles: [{ ...createKikoeruTracks().mediaFiles[0], path: url, url }] });
      }
      if (channel === channels.mediaCacheResolve) return version === 1 ? "http://127.0.0.1:12400/kuma/old.mp3"
        : new Promise<string>(resolve => { resolveRetry = resolve; });
    }});
    Object.assign(window.dlsitePlayer, { platform: "ios", isMobile: true, isTauri: true, supportsMediaCache: true });
    window.dlsitePlayer.nativeAudio = {
      command: async request => request.op !== "set" ? null : {
        revision: request.revision, phase: "web", code: "unsupported", positionMs: 8000, autoplay: false,
        sequence: 1, serial: 1, id: 1, index: 0, queueLength: 1, durationMs: 90000, canNext: false, canPrevious: false, volume: 1,
      },
      onState: () => () => {},
    };
    const { play } = installStatefulMediaMocks();
    const { container, unmount } = renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    const detail = within(screen.getByRole("region", { name: "作品详情" }));
    fireEvent.click(await detail.findByRole("button", { name: "播放音轨 track.mp3" }));
    await waitFor(() => expect(container.querySelector("audio")?.src).toContain("old.mp3"));
    const audio = container.querySelector("audio")!;
    Object.defineProperty(audio, "duration", { configurable: true, value: 90 });
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(8);
    expect(play).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    audio.currentTime = 60;
    fireEvent.timeUpdate(audio);
    version++;
    fireEvent.click(detail.getByRole("button", { name: "刷新数据" }));
    await waitFor(() => expect(detail.getByRole("button", { name: "刷新数据" })).toBeEnabled());
    expect(audio.src).toContain("old.mp3");
    Object.defineProperty(audio, "error", { configurable: true, value: { code: 2 } });
    Object.defineProperty(audio, "paused", { configurable: true, value: true });
    audio.currentTime = 0;
    fireEvent.error(audio);
    fireEvent.timeUpdate(audio);
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    await waitFor(() => expect(resolveRetry).toBeDefined());
    expect(audio.hasAttribute("src")).toBe(false);
    Object.defineProperty(audio, "error", { configurable: true, value: null });
    await act(async () => resolveRetry("http://127.0.0.1:12400/kuma/new.mp3"));
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(60);
    expect(play).toHaveBeenCalledTimes(2);
    expect(invoke).not.toHaveBeenCalledWith(channels.playbackGetState, expect.anything());
    unmount();
  });

  it.each(["first", "second"])("同服登录 %s 不让旧播放会话覆盖其他账号的顺序", async (next) => {
    const serverUrl = "http://192.168.1.20:8888";
    const work = createKikoeruWork("账号队列", { rootPaths: [`kikoeru:${serverUrl}`] });
    let user = "first";
    const {root} = installKikoeruBridge({work,serverUrl,extra:(channel,payload): unknown => {
      if (channel === channels.kikoeruAccounts) return [{serverUrl,username:user,hasSavedPassword:true}];
      if (channel === channels.kikoeruConnect) {
        user = (payload as {username:string}).username;
        return {root, probe:{online:true}};
      }
      if (channel === channels.kikoeruGetTracks) {
        const url = serverUrl + "/api/media/a?owner=" + user;
        return createKikoeruTracks({mediaFiles:[{...createKikoeruTracks().mediaFiles[0],url,path:url}]});
      }
    }});
    const save = vi.fn(async () => true);
    window.dlsitePlayer.queueHistory = {save,forget:vi.fn(),read:vi.fn(async () => ({
      scope:user, saved:user === "first" ? null : {track:"0:audio:c.mp3",manual:["0:audio:c.mp3"],repeatMode:"one" as const},
    }))};
    const {container} = renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    fireEvent.click(await screen.findByRole("button",{name:"播放音轨 track.mp3"}));
    await waitFor(() => expect(save).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button",{name:"返回作品库"}));
    fireEvent.click(screen.getByRole("button",{name:"服务器设置"}));
    fireEvent.click(await screen.findByRole("button",{name:"编辑Kikoeru 服务器"}));
    expect(screen.getByLabelText("Kikoeru 用户名")).toHaveValue("first");
    fireEvent.change(screen.getByLabelText("Kikoeru 用户名"),{target:{value:next}});
    fireEvent.change(screen.getByLabelText("Kikoeru 密码"),{target:{value:"test-only"}});
    save.mockClear();
    fireEvent.click(screen.getByRole("button",{name:"保存并连接"}));
    await openKikoeruWorkDetails(work.title!);
    await screen.findByRole("button",{name:"播放音轨 track.mp3"});
    await waitFor(() => expect(screen.getByRole("button",{name:"刷新数据"})).toBeEnabled());
    expect(user).toBe(next);
    if (next === "second") {
      expect(save).not.toHaveBeenCalled();
      expect(container.querySelector("audio")?.getAttribute("src")).toBeFalsy();
    } else expect(container.querySelector("audio")?.src).toContain("owner=first");
  });

  it("WebView 换签不重启当前媒体，更名后按新顺序前后切歌都用新地址", async () => {
    const work = createKikoeruWork("换签续播");
    const tracks = (version: number) => createKikoeruTracks({
      audioCount: 2, subtitleFiles: [], hasSubtitles: false,
      mediaFiles: ["a","b"].map(id => {
        const path = `http://kikoeru.local:8888/api/tracks/${id}?v=${version}`;
        return { id, type:"audio", relativePath:id === "a" && version > 1 ? "renamed.mp3" : id+".mp3", path, url:path };
      }),
    });
    let server = tracks(1);
    const {invoke} = installKikoeruBridge({work,extra:async (channel,payload) => {
      if (channel === channels.kikoeruGetTracks) return server;
      if (channel === channels.mediaCacheResolve) return (payload as {url:string}).url;
    }});
    window.dlsitePlayer.supportsMediaCache = true;
    const { pause, play } = installStatefulMediaMocks();
    const { container } = renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    const detail = within(screen.getByRole("region", { name:"作品详情" }));
    fireEvent.click(await detail.findByRole("button", {name:"播放音轨 a.mp3"}));
    await waitFor(() => expect(play).toHaveBeenCalled());
    const audio = container.querySelector("audio")!;
    Object.defineProperty(audio,"currentTime",{value:42,configurable:true,writable:true});
    const calls = () => invoke.mock.calls.filter(([channel]) => channel === channels.mediaCacheResolve)
      .map(([,args]) => (args as {url:string}).url);
    const initial = server.mediaFiles[0].url;
    server = tracks(2);
    pause.mockClear();
    fireEvent.click(detail.getByRole("button",{name:"刷新数据"}));
    await waitFor(() => expect(detail.getByRole("button",{name:"刷新数据"})).toBeEnabled());
    expect(audio.src).toBe(initial);
    expect(pause).not.toHaveBeenCalled();
    expect(screen.getByRole("button",{name:"下一项"})).toBeDisabled();
    fireEvent.click(screen.getByRole("button",{name:"上一项"}));
    await waitFor(() => expect(audio.src).toBe(server.mediaFiles[1].url));
    expect(invoke).toHaveBeenCalledWith(channels.playbackSaveState,
      expect.objectContaining({workId:work.id,relativePath:"renamed.mp3",positionMs:42000}));
    fireEvent.click(screen.getByRole("button",{name:"下一项"}));
    await waitFor(() => expect(audio.src).toBe(server.mediaFiles[0].url));
    expect(calls()).toEqual([initial,server.mediaFiles[1].url,server.mediaFiles[0].url]);
  });

  it("暂停后刷新串流地址只更新目录，不把刷新当作一次新的播放", async () => {
    const work = createKikoeruWork("暂停刷新");
    let revision = 0;
    const { invoke } = installKikoeruBridge({ work, extra: (channel, payload) => {
      if (channel === channels.kikoeruGetTracks) {
        const path = "https://example.invalid/track?v=" + ++revision;
        return createKikoeruTracks({ mediaFiles: [{ ...createKikoeruTracks().mediaFiles[0], path, url: path }] });
      }
      if (channel === channels.playbackRememberWork) {
        const indexOnly = (payload as { queueOnly?: boolean }).queueOnly;
        return { ok: true, lastPlayedAt: indexOnly ? "2026-11-05T01:00:00Z" : "2026-11-05T02:00:00Z" };
      }
    } });
    window.dlsitePlayer.isTauri = true;
    const { play } = installStatefulMediaMocks();
    renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    fireEvent.click(await screen.findByRole("button", { name: "播放音轨 track.mp3" }));
    const pause = await screen.findByRole("button", { name: "暂停" });
    const remembered = () => invoke.mock.calls.filter(([c]) => c === channels.playbackRememberWork);
    await waitFor(() => expect(remembered()).toHaveLength(1));
    fireEvent.click(pause);
    fireEvent.click(screen.getByRole("button", { name: "刷新数据" }));
    await waitFor(() => expect(remembered()).toHaveLength(2));
    expect(remembered()[0][1]).not.toHaveProperty("queueOnly");
    expect(remembered()[1][1]).toMatchObject({ queueOnly: true });
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("refreshes Kikoeru files during playback without rebuilding, pausing, or resetting the audio transport", async () => {
    const work = createKikoeruWork("播放中刷新目录验收");
    const originalTracks = createKikoeruTracks({ subtitleFiles: [], hasSubtitles: false });
    let serverTracks = originalTracks;
    installKikoeruBridge({
      work,
      extra: async (channel) => {
        if (channel === channels.kikoeruGetTracks) return serverTracks;
        if (channel === channels.playbackRememberWork) return { ok: true, lastPlayedAt: "2026-11-05T01:02:03.000Z" };
        return undefined;
      },
    });
    const { pause, play } = installStatefulMediaMocks();
    const { container } = renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    const detail = within(screen.getByRole("region", { name: "作品详情" }));
    fireEvent.click(await detail.findByRole("button", { name: "播放音轨 track.mp3" }));
    await waitFor(() => expect(play).toHaveBeenCalled());
    const audio = container.querySelector("audio")!;
    await waitFor(() => expect(audio.paused).toBe(false));
    Object.defineProperty(audio, "currentTime", { configurable: true, writable: true, value: 37.5 });
    fireEvent.timeUpdate(audio);
    const originalSource = audio.getAttribute("src");
    const load = vi.mocked(HTMLMediaElement.prototype.load);
    play.mockClear();
    pause.mockClear();
    load.mockClear();

    serverTracks = createKikoeruTracks({
      mediaFiles: [originalTracks.mediaFiles[0], {
        ...originalTracks.mediaFiles[0], id: "new-bonus", relativePath: "new-bonus.mp3",
        path: "/library/RJ01000001/new-bonus.mp3", url: "http://kikoeru.local:8888/api/tracks/new-bonus",
      }],
      subtitleFiles: [], audioCount: 2, hasSubtitles: false,
    });
    fireEvent.click(detail.getByRole("button", { name: "刷新数据" }));
    await detail.findByRole("button", { name: "播放音轨 new-bonus.mp3" });
    await waitFor(() => expect(detail.getByRole("button", { name: "刷新数据" })).toBeEnabled());
    expect(container.querySelector("audio")).toBe(audio);
    expect(audio.getAttribute("src")).toBe(originalSource);
    expect(audio.currentTime).toBe(37.5);
    expect(audio.paused).toBe(false);
    expect(pause).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
  });

  it("桌面端重新打开 Kikoeru 详情时沿用文件清单，手动刷新仍然请求新清单", async () => {
    const work = createKikoeruWork("桌面文件清单复用");
    const { invoke } = installKikoeruBridge({ work });
    Object.assign(window.dlsitePlayer, { isTauri: true, platform: "darwin", readWorkImage: vi.fn() });
    const requests = () => invoke.mock.calls.filter(([channel]) => channel === channels.kikoeruGetTracks).length;
    renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    await screen.findByRole("button", { name: "播放音轨 track.mp3" });
    expect(requests()).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "返回作品库" }));
    await openKikoeruWorkDetails(work.title!);
    await screen.findByRole("button", { name: "播放音轨 track.mp3" });
    expect(requests()).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "刷新数据" }));
    await waitFor(() => expect(requests()).toBe(2));
    await waitFor(() => expect(screen.getByRole("button", { name: "刷新数据" })).toBeEnabled());
  });

  it("bypasses cached Kikoeru tracks when reopening details and when opening a recent work", async () => {
    const baseWork = createKikoeruWork("重复打开与最近播放刷新验收");
    const oldTracks = createKikoeruTracks({ subtitleFiles: [], hasSubtitles: false });
    const cachedWork: LibraryWorkSummary = {
      ...baseWork, ...oldTracks, lastPlayedAt: "2026-11-05T01:02:03.000Z",
    };
    let serverTracks = oldTracks;
    const { invoke } = installKikoeruBridge({
      work: baseWork,
      extra: async (channel) => {
        if (channel === channels.kikoeruGetTracks) return serverTracks;
        if (channel === channels.libraryListWorks) return [cachedWork];
        return undefined;
      },
    });
    const requests = () => invoke.mock.calls.filter(([channel]) => channel === channels.kikoeruGetTracks).length;
    const renamedTracks = (name: string) => createKikoeruTracks({
      mediaFiles: [{ ...oldTracks.mediaFiles[0], id: name, relativePath: `${name}.mp3`, path: `/library/RJ01000001/${name}.mp3`, url: `http://kikoeru.local:8888/api/tracks/${name}` }],
      subtitleFiles: [], hasSubtitles: false,
    });
    renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(baseWork.title!);
    await screen.findByRole("button", { name: "播放音轨 track.mp3" });
    const initialRequests = requests();
    fireEvent.click(screen.getByRole("button", { name: "返回作品库" }));

    serverTracks = renamedTracks("reopened");
    await openKikoeruWorkDetails(baseWork.title!);
    await screen.findByRole("button", { name: "播放音轨 reopened.mp3" });
    expect(requests()).toBeGreaterThan(initialRequests);
    expect(screen.queryByRole("button", { name: "播放音轨 track.mp3" })).toBeNull();
    const reopenedRequests = requests();
    fireEvent.click(screen.getByRole("button", { name: "返回作品库" }));

    serverTracks = renamedTracks("from-recent");
    openPlaylist("最近播放");
    fireEvent.click(await screen.findByRole("button", { name: `打开作品 ${baseWork.title}` }));
    await screen.findByRole("button", { name: "播放音轨 from-recent.mp3" });
    expect(requests()).toBeGreaterThan(reopenedRequests);
    expect(screen.queryByRole("button", { name: "播放音轨 track.mp3" })).toBeNull();
    expect(screen.queryByRole("button", { name: "播放音轨 reopened.mp3" })).toBeNull();
  });

  it("remembers the resolved Kikoeru work when playback starts", async () => {
    const work = createKikoeruWork("最近播放作品");
    const lastPlayedAt = "2026-07-17T08:00:00.000Z";
    const { invoke, root, tracks } = installKikoeruBridge({
      work,
      extra: async (channel) => {
        if (channel === channels.playbackRememberWork) return { ok: true, lastPlayedAt };
        return undefined;
      },
    });

    renderLibrary("Kikoeru");

    await openKikoeruWorkDetails("最近播放作品");
    fireEvent.click(screen.getByRole("button", { name: "播放音轨 track.mp3" }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(channels.playbackRememberWork, {
        rootId: root.id,
        work: expect.objectContaining({
          id: work.id,
          title: "最近播放作品",
          mediaFiles: tracks.mediaFiles,
        }),
      });
    });
  });

  it.each(["folder/second.mp3", "已移除.mp3"])("在线继续播放用最新目录匹配上次音轨 %s，缺失时回退首轨", async (lastPlayedRelativePath) => {
    const work = createKikoeruWork("续播多轨");
    const first = createKikoeruTracks().mediaFiles[0];
    const second = { ...first, id: "second", path: "/fresh/second", url: "http://kikoeru.local:8888/second", relativePath: "folder/second.mp3" };
    const tracks = createKikoeruTracks({ mediaFiles: [second, first], audioCount: 2 });
    const { invoke } = installKikoeruBridge({
      work, tracks,
      extra: (channel) => channel === channels.libraryListWorks ? [{
        ...work, lastPlayedRelativePath, progress: 0.3,
        mediaFiles: [first, { ...second, path: "/expired", url: "http://old.invalid/expired" }],
      }] : undefined,
    });
    const { container } = renderLibrary("Kikoeru");
    const expected = lastPlayedRelativePath === second.relativePath ? second : first;
    fireEvent.click(await screen.findByRole("button", { name: "播放作品 续播多轨" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.playbackGetState, expected.path));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.playbackRememberWork, expect.objectContaining({
      work: expect.objectContaining({id:work.id}),
    })));
    expect(container.querySelector("audio")).toHaveAttribute("src", expected.url);
    expect(invoke).not.toHaveBeenCalledWith(channels.playbackGetState, "/expired");
  });

  it("文件点播只连播当前层，切换分支和同曲切换入口不串队列", async () => {
    const work = createKikoeruWork("分支问答");
    const mediaFiles = [
      "本篇/1.YES/1.YES/Q3.wav", "本篇/1.YES/Q10.wav", "本篇/2.NO/Q9.wav",
      "本篇/Q1.wav", "曲目汇总/Q1.wav", "本篇\\1.YES\\Q2.wav",
    ].map((relativePath, i) => ({
      id: String(i), type: "audio" as const, relativePath, path: "/media/" + i,
      url: "http://kikoeru.local:8888/api/tracks/" + i,
    }));
    const tracks = createKikoeruTracks({ mediaFiles, audioCount: mediaFiles.length });
    const { invoke } = installKikoeruBridge({ work, tracks });
    installStatefulMediaMocks();
    const { container } = renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    const button = (name: string | RegExp) => screen.getByRole("button", { name });
    const audio = container.querySelector("audio")!;
    fireEvent.click((await screen.findAllByRole("button", { name: "播放音轨 Q1.wav" }))[0]);
    await screen.findByRole("button", { name: "暂停" });
    expect(button("下一项")).toBeEnabled();
    audio.currentTime = 19;
    fireEvent.timeUpdate(audio);
    fireEvent.click(button("暂停"));
    invoke.mockClear();

    fireEvent.click(screen.getByRole("tab", { name: /文件/ }));
    const files = within(document.getElementById("work-detail-files")!);
    fireEvent.click(files.getByRole("button", { name: "收起文件夹 曲目汇总" }));
    fireEvent.click(files.getByRole("button", { name: "播放音轨 Q1.wav" }));
    expect(audio.paused).toBe(false);
    expect(audio.currentTime).toBe(19);
    expect(invoke).not.toHaveBeenCalledWith(channels.playbackGetState, expect.anything());
    expect(button("上一项")).toBeDisabled();
    expect(button("下一项")).toBeDisabled();
    fireEvent.click(button(/从第 1 轨继续/));
    fireEvent.ended(audio);
    expect(audio.src).toBe(mediaFiles[3].url);
    expect(button("下一项")).toBeDisabled();

    fireEvent.click(files.getByRole("button", { name: "展开文件夹 1.YES" }));
    fireEvent.click(files.getByRole("button", { name: "播放音轨 Q2.wav" }));
    await waitFor(() => expect(audio.src).toBe(mediaFiles[5].url));
    expect(button("上一项")).toBeDisabled();
    expect(button("下一项")).toBeEnabled();
    fireEvent.ended(audio);
    await waitFor(() => expect(audio.src).toBe(mediaFiles[1].url));
    expect(button("上一项")).toBeEnabled();
    expect(button("下一项")).toBeDisabled();

    fireEvent.click(screen.getByRole("tab", { name: /音轨/ }));
    fireEvent.click(button("播放音轨 Q10.wav"));
    expect(button("下一项")).toBeEnabled();
    fireEvent.click(button("播放队列"));
    expect(screen.getAllByRole("button", { name: /^播放队列第/ })).toHaveLength(mediaFiles.length);
  });

  it.each(["手动选择", "自然结束", "同名重复"])("同一链接在目录中出现多次时，%s仍切到对应条目", async mode => {
    const work = createKikoeruWork("共用链接");
    const file = createKikoeruTracks().mediaFiles[0];
    const second = { ...file, relativePath: mode === "同名重复" ? file.relativePath : "分支/相同内容.mp3" };
    const tracks = createKikoeruTracks({ mediaFiles: [file, second], audioCount: 2 });
    installKikoeruBridge({ work, tracks });
    const { play } = installStatefulMediaMocks();
    const { container } = renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    const rows = await screen.findAllByRole("button", { name: /^播放音轨 / });
    expect(rows).toHaveLength(2);
    fireEvent.click(rows[0]);
    await screen.findByRole("button", { name: "暂停" });
    const audio = container.querySelector("audio")!;
    if (mode === "自然结束") fireEvent.ended(audio);
    else fireEvent.click(rows[1]);
    await waitFor(() => expect(play).toHaveBeenCalledTimes(2));
    expect(rows[0]).not.toHaveAttribute("aria-current");
    expect(rows[1]).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("button", { name: /从第 2 轨继续/ })).toBeVisible();
    expect(screen.getByRole("button", { name: "上一项" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "下一项" })).toBeDisabled();
    fireEvent.click(rows[1]);
    expect(play).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("tab", { name: /文件/ }));
    const files = within(document.getElementById("work-detail-files")!);
    const current = files.getAllByRole("button", { current: true });
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveAccessibleName(mode === "同名重复" ? "播放音轨 track.mp3" : "播放音轨 相同内容.mp3");
  });

  it.each([false, true])("同一链接分别加入队列时使用菜单对应的目录项，移动端 %s", async mobile => {
    const work = createKikoeruWork("共用链接排队");
    const file = createKikoeruTracks().mediaFiles[0];
    const second = { ...file, relativePath: "分支/相同内容.mp3" };
    const tracks = createKikoeruTracks({ mediaFiles: [file, second], audioCount: 2 });
    installKikoeruBridge({ work, tracks });
    Object.assign(window.dlsitePlayer, { isTauri: true, isMobile: mobile, platform: mobile ? "ios" : "darwin" });
    const { play } = installStatefulMediaMocks();
    renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    if (mobile) fireEvent.click(await screen.findByRole("button", { name: "更多音轨操作 相同内容.mp3" }));
    else fireEvent.contextMenu(await screen.findByRole("button", { name: "播放音轨 相同内容.mp3" }));
    fireEvent.click(await screen.findByRole(mobile ? "button" : "menuitem", { name: "下一首播放" }));
    expect(play).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "播放" }));
    expect(await screen.findByRole("button", { name: "从第 2 轨继续 相同内容.mp3" })).toBeVisible();
  });

  it.each(["已暂停", "尚未开播", "播放失败", "已结束"])("重载后临时队列%s，详情续播区分实际播放项与保存的队列", async mode => {
    const work = createKikoeruWork("后台暂停");
    const file = createKikoeruTracks().mediaFiles[0];
    const tracks = createKikoeruTracks({ audioCount: 2, mediaFiles: [file, { ...file }] });
    const album = { ...work, ...tracks, mediaFiles: tracks.mediaFiles.map(row => ({ ...row })) };
    const { invoke } = installKikoeruBridge({ work, tracks, extra: (channel, payload) => {
      if (channel === channels.libraryListWorks && (payload as { queueWorkIds?: string[] })?.queueWorkIds) return [album];
    } });
    const paused = mode === "已暂停";
    const saved: NativeAudioState = {
      revision: 500, sequence: 3, serial: 1, id: 7, index: 1, queueLength: 2,
      phase: mode === "播放失败" ? "error" : mode === "已结束" ? "ended" : "paused",
      pausedAfterStart: paused || undefined, temporary: true, fromFileTree: true,
      autoplay: false, positionMs: 37000, durationMs: 90000, volume: 1, canNext: false, canPrevious: true,
      repeatMode: "off", catalog: [0, 1].map(i => [work.id, file.relativePath, "audio", file.id, i]),
    };
    const command = vi.fn<NativeAudio["command"]>(async request => request.op === "snapshot" ? saved : null);
    const save = vi.fn();
    Object.assign(window.dlsitePlayer, { isTauri: true, isMobile: true, platform: "ios",
      nativeAudio: { command, onState: () => () => {} },
      queueHistory: { save, read: async () => ({ scope: "", saved: { track: "0:audio:track.mp3", repeatMode: "off" } }) },
    });
    const { container } = renderLibrary("Kikoeru");
    await waitFor(() => expect(container.querySelector('.mobile-mini[data-engine="system"]')).toBeTruthy());
    await openKikoeruWorkDetails(work.title!);
    const resume = await screen.findByRole("button", { name: "从第 " + (paused ? 2 : 1) + " 轨继续 track.mp3" });
    const rows = screen.getAllByRole("button", { name: "播放音轨 track.mp3" });
    expect(rows[1].getAttribute("aria-current")).toBe(paused ? "true" : null);
    expect(save).not.toHaveBeenCalled();
    expect(invoke.mock.calls.some(([channel]) => channel === channels.playbackRememberWork)).toBe(false);
    if (paused) {
      fireEvent.click(resume);
      await waitFor(() => expect(command).toHaveBeenCalledWith({ op: "play", revision: saved.revision }));
      expect(command.mock.calls.every(([request]) => request.op === "snapshot" || request.op === "play")).toBe(true);
    }
  });

  it.each([false, true])("原生队列迟于详情恢复，重名音轨高亮、继续和切换使用正确条目，地址换序 %s", async reordered => {
    const work = createKikoeruWork("恢复后台队列");
    const file = createKikoeruTracks().mediaFiles[0];
    const second = reordered ? { ...file, path: "second", url: file.url + "?2" } : { ...file };
    const tracks = createKikoeruTracks({ audioCount: 2, mediaFiles: [file, second] });
    const album = { ...work, ...tracks, mediaFiles: reordered ? [{ ...second }, { ...file }] : [{ ...file }, { ...second }] };
    installKikoeruBridge({ work, tracks, extra: (channel, payload) => {
      if (channel === channels.libraryListWorks && (payload as { queueWorkIds?: string[] })?.queueWorkIds) return [album];
    } });
    const saved: NativeAudioState = {
      revision: 500, sequence: 3, serial: 1, id: 7, index: 1, queueLength: 2, phase: reordered ? "paused" : "playing",
      temporary: reordered, pausedAfterStart: reordered, autoplay: !reordered, positionMs: 12345, durationMs: 90000, volume: 1, canNext: false, canPrevious: true,
      repeatMode: "off", catalog: [0, 1].map(i => [work.id, file.relativePath, "audio", file.id, i]),
    };
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const command = vi.fn<NativeAudio["command"]>(async request => {
      if (request.op === "snapshot") { await gate; return saved; }
      return { ...saved, revision: request.revision, sequence: 4, index: request.op === "select" ? request.index : 1 };
    });
    Object.assign(window.dlsitePlayer, { isTauri: true, isMobile: true, platform: "ios", nativeAudio: { command, onState: () => () => {} } });
    renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    const rows = await screen.findAllByRole("button", { name: "播放音轨 track.mp3" });
    await act(async () => release());
    const active = reordered ? 0 : 1;
    const resume = await screen.findByRole("button", { name: `从第 ${active + 1} 轨继续 track.mp3` });
    expect(rows[1 - active]).not.toHaveAttribute("aria-current");
    expect(rows[active]).toHaveAttribute("aria-current", "true");
    if (reordered) {
      fireEvent.click(screen.getAllByRole("button", { name: "更多音轨操作 track.mp3" })[active]);
      fireEvent.click(await screen.findByRole("button", { name: "下一首播放" }));
      expect(await screen.findByText("当前播放项已在队列中")).toBeVisible();
      fireEvent.click(resume);
      await waitFor(() => expect(command).toHaveBeenCalledWith({ op: "play", revision: saved.revision }));
      expect(command.mock.calls.every(([request]) => request.op === "snapshot" || request.op === "play")).toBe(true);
    } else {
      fireEvent.click(rows[0]);
      await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({ op: "select", index: 0 })));
      expect(rows[0]).toHaveAttribute("aria-current", "true");
    }
  });

  it("暂停后点击同一音轨或队列当前项从原位置恢复，不重复加载", async () => {
    const work = createKikoeruWork("原位恢复");
    const { invoke } = installKikoeruBridge({ work });
    installStatefulMediaMocks();
    const { container } = renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    const track = await screen.findByRole("button", { name: "播放音轨 track.mp3" });
    fireEvent.click(track);
    const audio = container.querySelector("audio")!;
    await screen.findByRole("button", { name: "暂停" });
    audio.currentTime = 23.5;
    fireEvent.timeUpdate(audio);
    invoke.mockClear();
    for (const queue of [false, true]) {
      fireEvent.click(screen.getByRole("button", { name: "暂停" }));
      expect(audio.paused).toBe(true);
      if (queue) {
        fireEvent.click(screen.getByRole("button", { name: "播放队列" }));
        fireEvent.click(screen.getByRole("button", { name: /播放队列第 1 项/ }));
      } else fireEvent.click(track);
      expect(audio.paused).toBe(false);
      expect(audio.currentTime).toBe(23.5);
    }
    expect(invoke.mock.calls.some(([channel]) => channel === channels.playbackGetState)).toBe(false);
  });

  it.each(["audio", "video"] as const)("设置中的倒计时在离开页面后停止 %s，保留进度并退出播放详情", async type => {
    const work = createKikoeruWork("睡前播放", { videoCount: 1 });
    const audio = createKikoeruTracks().mediaFiles[0];
    const video = { id: "movie", type: "video" as const, path: "/movie.mp4",
      relativePath: "movie.mp4", url: "http://kikoeru.local:8888/movie.mp4" };
    const tracks = createKikoeruTracks({ mediaFiles: [audio, video], videoCount: 1 });
    const { invoke } = installKikoeruBridge({ work, tracks });
    installStatefulMediaMocks();
    const { container } = renderLibrary("Kikoeru");
    fireEvent.click(await screen.findByRole("button", { name: "播放作品 睡前播放" }));
    await screen.findByRole("button", { name: "暂停" });
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    fireEvent.change(screen.getByLabelText("定时分钟数"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "开始定时" }));
    expect(screen.getByRole("timer")).toHaveTextContent("02:00");
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start + 90_000);
    if (type === "video") {
      fireEvent.ended(container.querySelector("audio")!);
      await screen.findByLabelText("正在播放视频缩略图");
    }
    fireEvent.click(screen.getByRole("button", { name: "打开正在播放详情" }));
    const el = container.querySelector(type)!;
    await waitFor(() => expect(el.paused).toBe(false));
    el.currentTime = 24;
    fireEvent.timeUpdate(el);
    expect(screen.getByRole("region", { name: "正在播放详情" })).toBeVisible();
    invoke.mockClear();
    now.mockReturnValue(start + 120_000);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(el.paused).toBe(true);
    expect(invoke).toHaveBeenCalledWith(channels.playbackSaveState, expect.objectContaining({
      filePath: (type === "video" ? video : audio).path, positionMs: 24000,
    }));
    expect(screen.queryByRole("region", { name: "正在播放详情" })).toBeNull();
    expect(screen.queryByRole("button", { name: "停止播放" })).toBeNull();
    expect(screen.getByRole("button", { name: "开始定时" })).toBeEnabled();
  });

  it("底栏暂停后仍能停止播放，保留续播位置并清空队列", async () => {
    const work = createKikoeruWork("停止测试");
    const { invoke, tracks } = installKikoeruBridge({ work });
    installStatefulMediaMocks();
    const { container } = renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    const bar = container.querySelector(".player-bar")!;
    expect(bar).not.toBeVisible();
    expect(screen.queryByRole("button", { name: "停止播放" })).toBeNull();
    const track = screen.getByRole("button", { name: "播放音轨 track.mp3" });
    fireEvent.click(track);
    const pause = await screen.findByRole("button", { name: "暂停" });
    const stop = screen.getByRole("button", { name: "停止播放" });
    expect(bar).toBeVisible();
    const audio = container.querySelector("audio")!;
    audio.currentTime = 23.5;
    fireEvent.timeUpdate(audio);
    fireEvent.click(pause);
    expect(stop).toBeEnabled();
    invoke.mockClear();
    fireEvent.click(stop);
    expect(invoke).toHaveBeenCalledWith(channels.playbackSaveState, expect.objectContaining({
      filePath: tracks.mediaFiles[0].path, positionMs: 23500,
    }));
    expect(audio).not.toHaveAttribute("src");
    expect(stop).toBeDisabled();
    expect(bar).not.toBeVisible();
    expect(screen.queryByRole("button", { name: "播放队列" })).toBeNull();
    expect(bar.querySelector('[aria-label="播放进度"]')).toHaveValue("0");
    fireEvent.click(track);
    expect(bar).toBeVisible();
    expect(container.querySelector("audio")).toBe(audio);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.playbackGetState, tracks.mediaFiles[0].path));
  });

  it("读取续播位置时停止，保留原进度并取消自动播放", async () => {
    const work = createKikoeruWork("加载中停止");
    let resolvePosition!: (value: { positionMs: number }) => void;
    const position = new Promise<{ positionMs: number }>((resolve) => { resolvePosition = resolve; });
    const { invoke } = installKikoeruBridge({
      work, extra: (channel) => channel === channels.playbackGetState ? position : undefined,
    });
    renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    fireEvent.click(screen.getByRole("button", { name: "播放音轨 track.mp3" }));
    fireEvent.click(screen.getByRole("button", { name: "停止播放" }));
    await act(async () => { resolvePosition({ positionMs: 23000 }); });
    expect(invoke).not.toHaveBeenCalledWith(channels.playbackSaveState, expect.anything());
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  });

  it("keeps the same audio transport while entering playback details and dismisses its menu before leaving", async () => {
    const work = createKikoeruWork("底栏位置验收");
    installKikoeruBridge({ work });
    const { play } = installStatefulMediaMocks();
    const { container } = renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    fireEvent.click(screen.getByRole("button", { name: "播放音轨 track.mp3" }));
    await waitFor(() => expect(play).toHaveBeenCalled());

    const audio = container.querySelector("audio")!;
    const footer = container.querySelector(".player-bar")! as HTMLElement;
    const controls = within(footer);
    const pauseButton = controls.getByRole("button", { name: "暂停" });
    const infoButton = controls.getByRole("button", { name: "打开正在播放详情" });
    fireEvent.click(infoButton);

    const nowPlaying = screen.getByRole("region", { name: "正在播放详情" });
    expect(controls.queryByRole("button", { name: "打开正在播放详情" })).toBeNull();
    expect(infoButton).toHaveAttribute("aria-hidden", "true");
    expect(infoButton).toBeDisabled();
    expect(within(nowPlaying).queryByLabelText("播放控制")).toBeNull();
    expect(controls.getByRole("button", { name: "暂停" })).toBe(pauseButton);
    expect(container.querySelector("audio")).toBe(audio);
    expect(audio.paused).toBe(false);

    const queueToggle = controls.getByRole("button", { name: "播放队列" });
    expect(queueToggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(queueToggle);
    expect(within(nowPlaying).getByRole("region", { name: "同步字幕" })).toHaveTextContent("暂未识别到字幕");
    fireEvent.click(queueToggle);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(controls.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("region", { name: "正在播放详情" })).toBe(nowPlaying);
    expect(controls.getByRole("button", { name: "播放队列" })).toHaveFocus();

    fireEvent.click(pauseButton);
    expect(audio.paused).toBe(true);
    fireEvent.click(within(nowPlaying).getByRole("button", { name: "返回" }));
    expect(screen.getByRole("region", { name: "作品详情" })).toBeTruthy();
    expect(controls.getByRole("button", { name: "打开正在播放详情" })).toBe(infoButton);
    expect(infoButton).not.toHaveAttribute("aria-hidden");
    expect(container.querySelector("audio")).toBe(audio);
    expect(audio.paused).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    fireEvent.click(footer.querySelector(".player-time")!);
    expect(screen.getByRole("region", { name: "正在播放详情" })).toBeTruthy();
    expect(queueToggle).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelector("audio")).toBe(audio);
    fireEvent.click(footer);
    expect(screen.queryByRole("region", { name: "正在播放详情" })).toBeNull();
    expect(screen.getByRole("region", { name: "设置" })).toBeVisible();
    expect(audio.paused).toBe(true);
    expect(container.querySelector("audio")).toBe(audio);
    expect(controls.getByRole("button", { name: "打开正在播放详情" })).toBeEnabled();
  });

  it.each([
    { coverPath: "file:///library/cover.png", artwork: [] },
    { coverPath: "https://kikoeru.local/api/cover/42", artwork: [{ src: "https://kikoeru.local/api/cover/42", sizes: "512x512" }] },
  ])("uses only supported system artwork while preserving the visible cover ($coverPath)", async ({ coverPath, artwork }) => {
    const originalSession = Object.getOwnPropertyDescriptor(navigator, "mediaSession");
    const originalMetadata = Object.getOwnPropertyDescriptor(globalThis, "MediaMetadata");
    const session = { metadata: null, playbackState: "none", setActionHandler: vi.fn(), setPositionState: vi.fn() };
    const metadataConstructor = vi.fn(function (init: MediaMetadataInit) { return { ...init }; });
    Object.defineProperty(navigator, "mediaSession", { configurable: true, value: session });
    Object.defineProperty(globalThis, "MediaMetadata", { configurable: true, value: metadataConstructor });
    let rendered: ReturnType<typeof render> | undefined;
    try {
      const work = createKikoeruWork("系统媒体封面验收", { coverPath });
      installKikoeruBridge({ work });
      rendered = renderLibrary("Kikoeru");
      await openKikoeruWorkDetails("系统媒体封面验收");
      fireEvent.click(screen.getByRole("button", { name: "播放音轨 track.mp3" }));

      await waitFor(() => expect(metadataConstructor).toHaveBeenCalledWith(expect.objectContaining({ artwork })));
      expect([...rendered.container.querySelectorAll("img")].some((image) => image.src === coverPath)).toBe(true);
      const audio = rendered.container.querySelector("audio")!;
      const published = metadataConstructor.mock.calls.length;
      Object.defineProperty(audio, "duration", { configurable: true, value: 100 });
      for (let second = 1; second <= 8; second++) {
        audio.currentTime = second;
        fireEvent.timeUpdate(audio);
      }
      fireEvent.seeked(audio);
      expect(metadataConstructor).toHaveBeenCalledTimes(published);
      expect(session.setPositionState).toHaveBeenLastCalledWith(expect.objectContaining({ position: 8, duration: 100 }));
    } finally {
      rendered?.unmount();
      if (originalSession) Object.defineProperty(navigator, "mediaSession", originalSession);
      else Reflect.deleteProperty(navigator, "mediaSession");
      if (originalMetadata) Object.defineProperty(globalThis, "MediaMetadata", originalMetadata);
      else Reflect.deleteProperty(globalThis, "MediaMetadata");
    }
  });

  it.each(["底栏", "空格键", "系统媒体键", "作品卡片"])("%s 暂停后，迟到的作品目录不能切歌或恢复播放", async mode => {
    const slow = createKikoeruWork("慢速作品");
    const playing = createKikoeruWork("当前作品", {
      id: "kikoeru:root-test:100002", metadataJson: { kikoeruWorkId: "100002" },
    });
    let finish!: (tracks: KikoeruTrackResult) => void;
    const pending = new Promise<KikoeruTrackResult>(resolve => { finish = resolve; });
    const { invoke, root, tracks } = installKikoeruBridge({
      work: slow,
      extra: (channel, payload) => {
        if (channel === channels.kikoeruListWorks) {
          return { items: [slow, playing], currentPage: 1, pageSize: 50, totalCount: 2, totalPages: 1 };
        }
        const workId = (payload as { workId?: string } | undefined)?.workId;
        if (channel === channels.kikoeruGetWork && workId === "100002") return playing;
        if (channel === channels.kikoeruGetTracks && workId === "100001") return pending;
      },
    });
    const original = Object.getOwnPropertyDescriptor(navigator, "mediaSession");
    let pause: MediaSessionActionHandler | null = null;
    Object.defineProperty(navigator, "mediaSession", { configurable: true, value: {
      setActionHandler(action: MediaSessionAction, handler: MediaSessionActionHandler | null) {
        if (action === "pause") pause = handler;
      },
    } });
    const { play } = installStatefulMediaMocks();
    const { container, unmount } = renderLibrary("Kikoeru");
    try {
      fireEvent.click(await screen.findByRole("button", { name: "播放作品 当前作品" }));
      await screen.findByRole("button", { name: "暂停作品 当前作品" });
      const audio = container.querySelector("audio")!;
      expect(audio.paused).toBe(false);
      fireEvent.click(screen.getByRole("button", { name: "播放作品 慢速作品" }));
      expect(invoke).toHaveBeenCalledWith(channels.kikoeruGetTracks, { rootId: root.id, workId: "100001" });
      if (mode === "空格键") fireEvent.keyDown(document.body, { key: " ", code: "Space" });
      else if (mode === "系统媒体键") act(() => pause!({ action: "pause" }));
      else fireEvent.click(screen.getByRole("button", { name: mode === "底栏" ? "暂停" : "暂停作品 当前作品" }));
      expect(audio.paused).toBe(true);
      await act(async () => {
        finish(createKikoeruTracks({
          mediaFiles: [{ type: "audio", path: "/slow.mp3", relativePath: "slow.mp3", url: "http://kikoeru.local:8888/slow.mp3" }],
        }));
        await pending;
      });
      expect(audio.paused).toBe(true);
      expect(audio.src).toBe(tracks.mediaFiles[0].url);
      expect(play).toHaveBeenCalledTimes(1);
    } finally {
      unmount();
      if (original) Object.defineProperty(navigator, "mediaSession", original);
      else Reflect.deleteProperty(navigator, "mediaSession");
    }
  });

  it.each(["拖动中", "松手后"])("原生播放器拖动甲的进度条，乙的目录在%s返回也不能切歌", async mode => {
    const first = createKikoeruWork("甲", { id: "kikoeru:root-test:100002", metadataJson: { kikoeruWorkId: "100002" } });
    const second = createKikoeruWork("乙");
    let finish!: (tracks: KikoeruTrackResult) => void;
    const pending = new Promise<KikoeruTrackResult>(resolve => { finish = resolve; });
    const { invoke, root } = installKikoeruBridge({ work: second, extra(channel, payload) {
      if (channel === channels.kikoeruListWorks) return { items: [first, second], currentPage: 1, pageSize: 50, totalCount: 2, totalPages: 1 };
      if (channel === channels.kikoeruGetTracks && (payload as { workId: string }).workId === "100001") return pending;
    } });
    const command = vi.fn<NativeAudio["command"]>(async request => request.op !== "set" && request.op !== "seek" ? null : {
      revision: request.revision, phase: "playing", autoplay: true, durationMs: 600000,
      positionMs: request.op === "seek" ? request.positionMs : 120000, sequence: request.op === "seek" ? 2 : 1,
      serial: 1, id: 1, index: 0, queueLength: 1, canNext: false, canPrevious: false, volume: 1,
    });
    Object.assign(window.dlsitePlayer, { isTauri: true, isMobile: true, platform: "ios", nativeAudio: { command, onState: () => () => {} } });
    renderLibrary("Kikoeru");
    fireEvent.click(await screen.findByRole("button", { name: "播放作品 甲" }));
    await screen.findByRole("button", { name: "暂停作品 甲" });
    fireEvent.click(screen.getByRole("button", { name: "播放作品 乙" }));
    expect(invoke).toHaveBeenCalledWith(channels.kikoeruGetTracks, { rootId: root.id, workId: "100001" });
    expect(screen.getByRole("button", { name: "取消准备播放 乙" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "打开正在播放详情" }));
    const slider = await screen.findByLabelText("播放进度");
    expect(slider).toHaveValue("120");
    const bar = slider.closest(".mobile-scrub")!;
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 300, 600, 50));
    const pointer = (type: string, clientX: number) => fireEvent(bar, Object.assign(
      new MouseEvent(type, { bubbles: true, clientX, clientY: 320 }), { pointerId: 1, pointerType: "touch", isPrimary: true }));
    pointer("pointerdown", 120);
    pointer("pointermove", 375);
    expect(slider).toHaveValue("375");
    expect(command).not.toHaveBeenCalledWith(expect.objectContaining({ op: "seek" }));
    const release = () => act(async () => { pointer("pointerup", 375); });
    if (mode === "松手后") await release();
    await act(async () => finish(createKikoeruTracks()));
    if (mode === "拖动中") await release();
    expect(command.mock.calls.map(([request]) => request).filter(request => request.op !== "snapshot")).toMatchObject([
      { op: "set", tracks: [{ workId: first.id }] }, { op: "seek", positionMs: 375000 },
    ]);
    expect(screen.getByLabelText("播放进度")).toHaveValue("375");
  });

  it.each(["等到目录", "取消", "离开", "手动下一首"])("自然结束不能吞掉正在准备的点播，用户仍能改主意 · %s", async mode => {
    const second = createKikoeruWork("乙");
    const first = createKikoeruWork("甲", { id: "kikoeru:root-test:100002", metadataJson: { kikoeruWorkId: "100002" } });
    const file = (name: string) => ({ id: name, type: "audio" as const, path: name, relativePath: name, url: "https://audio.test/" + name });
    const tracks = createKikoeruTracks({mediaFiles:[file("1.mp3"),file("2.mp3")],audioCount:2});
    let reply!: (data: KikoeruTrackResult) => void;
    const waiting = new Promise<KikoeruTrackResult>(r => { reply = r; });
    installKikoeruBridge({ work: second, tracks, extra(channel, payload) {
      if (channel === channels.kikoeruListWorks) return { items: [first, second], currentPage: 1, pageSize: 50, totalCount: 2, totalPages: 1 };
      if (channel === channels.kikoeruGetTracks && (payload as {workId:string}).workId === "100001") return waiting;
    } });
    installStatefulMediaMocks();
    const {container} = renderLibrary("Kikoeru");
    fireEvent.click(await screen.findByRole("button", { name: "播放作品 甲" }));
    await screen.findByRole("button", { name: "暂停作品 甲" });
    const audio = container.querySelector("audio")!;
    fireEvent.click(screen.getByRole("button", { name: "播放作品 乙" }));
    const cancel = screen.getByRole("button", { name: "取消准备播放 乙" });
    if (mode === "等到目录") fireEvent.ended(audio);
    if (mode === "取消") fireEvent.click(cancel);
    if (mode === "离开") fireEvent.click(screen.getByRole("button", { name: "设置" }));
    if (mode === "手动下一首") fireEvent.click(screen.getByRole("button", { name: "下一项" }));
    await act(async () => reply(createKikoeruTracks({mediaFiles:[file("new.mp3")]})));
    expect(audio.src).toBe(file(mode === "等到目录" ? "new.mp3" : mode === "手动下一首" ? "2.mp3" : "1.mp3").url);
  });

  it.each([true, false])("网关地址解析失败不改续播轨和最近记录，重试成功后才保存，宿主队列记录 %s", async host => {
    const work = createKikoeruWork("播出再记");
    let failed = true;
    const {invoke} = installKikoeruBridge({work,extra(channel) {
      if (channel === channels.mediaCacheResolve) {
        if (failed) throw new Error("断网");
        return "http://127.0.0.1:44200/kuma/test.wav";
      }
    }});
    const save = vi.fn(async () => true);
    Object.assign(window.dlsitePlayer, {isTauri:true, supportsMediaCache:true,
      queueHistory:host ? {read:async()=>({scope:"test",saved:null}),save,forget:vi.fn()} : undefined});
    const key = "playback.queue.v1:" + work.id;
    installStatefulMediaMocks();
    renderLibrary("Kikoeru");
    fireEvent.click(await screen.findByRole("button", {name:"播放作品 播出再记"}));
    await screen.findByText(/无法获取播放地址/);
    expect(save).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toBeNull();
    expect(invoke.mock.calls.filter(([c])=>c===channels.playbackRememberWork)).toHaveLength(0);
    failed = false;
    fireEvent.click(screen.getByRole("button",{name:"播放"}));
    await waitFor(() => expect(invoke.mock.calls.filter(([c])=>c===channels.playbackRememberWork)).toHaveLength(1));
    if (host) expect(save).toHaveBeenCalledTimes(1);
    else expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ track:"0:audio:track.mp3" });
  });

  it("keeps the last Kikoeru quick play selection when an earlier track request finishes late", async () => {
    const first = createKikoeruWork("慢速作品");
    const second = createKikoeruWork("后选作品", {
      id: "kikoeru:root-test:100002", metadataJson: { kikoeruWorkId: "100002" },
    });
    let finishFirst!: (tracks: KikoeruTrackResult) => void;
    const pending = new Promise<KikoeruTrackResult>((resolve) => { finishFirst = resolve; });
    const { invoke, root, tracks } = installKikoeruBridge({
      work: first,
      extra: (channel, payload) => {
        if (channel === channels.kikoeruListWorks) {
          return { items: [first, second], currentPage: 1, pageSize: 50, totalCount: 2, totalPages: 1 };
        }
        const workId = (payload as { workId?: string } | undefined)?.workId;
        if (channel === channels.kikoeruGetWork && workId === "100002") return second;
        if (channel === channels.kikoeruGetTracks && workId === "100001") return pending;
      },
    });
    const { play } = installStatefulMediaMocks();
    const { container } = renderLibrary("Kikoeru");
    fireEvent.click(await screen.findByRole("button", { name: "播放作品 慢速作品" }));
    expect(invoke).toHaveBeenCalledWith(channels.kikoeruGetTracks, { rootId: root.id, workId: "100001" });
    fireEvent.click(screen.getByRole("button", { name: "播放作品 后选作品" }));
    await screen.findByRole("button", { name: "暂停作品 后选作品" });

    await act(async () => {
      finishFirst(createKikoeruTracks({
        mediaFiles: [{ type: "audio", path: "/slow.mp3", relativePath: "slow.mp3", url: "http://kikoeru.local:8888/slow.mp3" }],
      }));
      await pending;
    });
    expect(screen.getByRole("button", { name: "暂停作品 后选作品" })).toBeInTheDocument();
    expect(container.querySelector("audio")).toHaveAttribute("src", tracks.mediaFiles[0].url);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("starts a video-only Kikoeru work from the library and loads its matching subtitles", async () => {
    const work = createKikoeruWork("远程视频作品", { audioCount: 0, videoCount: 1 });
    const subtitle = { id: "video-subtitle", path: "https://kikoeru.example.test/api/media/subtitle", relativePath: "movie.srt", url: "https://kikoeru.example.test/api/media/subtitle" };
    const video = { id: "video-track", type: "video" as const, path: "https://kikoeru.example.test/api/media/movie", relativePath: "movie.mp4", url: "https://kikoeru.example.test/api/media/movie", matchedSubtitle: subtitle };
    const tracks = createKikoeruTracks({ mediaFiles: [video], subtitleFiles: [subtitle], audioCount: 0, videoCount: 1 });
    const { invoke } = installKikoeruBridge({ work, tracks, extra: async (channel) => channel === channels.subtitleParse ? [] : undefined });
    renderLibrary("Kikoeru");
    await screen.findByRole("button", { name: "选择作品 远程视频作品" });
    fireEvent.click(screen.getByRole("button", { name: "播放作品 远程视频作品" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.playbackRememberWork, expect.objectContaining({
      work: expect.objectContaining({ mediaFiles: [video] }),
    })));
    expect(await screen.findByLabelText("正在播放视频缩略图")).toBeVisible();
    expect(screen.queryByRole("region", { name: "作品详情" })).toBeNull();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.subtitleParse, { path: subtitle.url }));
  });

  it("在最近播放启动，后台加载 Kikoeru 且保持原地址", async () => {
    const explicitServerUrl = "http://custom-kikoeru.local:9999";
    const work = createKikoeruWork("自定义来源作品", {
      rootPaths: [`kikoeru:${explicitServerUrl}`],
    });
    const { invoke, root } = installKikoeruBridge({ work, serverUrl: explicitServerUrl });

    render(<App />);

    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks, expect.objectContaining({ rootId: root.id })));
    expect(screen.getByRole("button", { name: "最近播放", pressed: true })).toBeVisible();
    fireEvent.click(await screen.findByRole("button", { name: "打开 Kikoeru" }));
    expect(await screen.findByRole("button", { name: "选择作品 自定义来源作品" })).toBeTruthy();
    const nav = within(screen.getByLabelText("资料库导航"));
    expect(nav.getByRole("button", { name: "在线库", current: "page" })).toHaveClass("active");
    const sources = within(screen.getByRole("group", { name: "在线库来源" }));
    expect(sources.getByRole("button", { name: "Kikoeru", pressed: true })).toBeVisible();
    expect(invoke).toHaveBeenCalledWith(
      channels.kikoeruListWorks,
      expect.objectContaining({ rootId: root.id }),
    );
    expect(invoke.mock.calls.some(([channel]) => channel === channels.kikoeruConnect)).toBe(false);
  });

  it("opens an explicit ASMR login and syncs personal playlists before playing a playlist work", async () => {
    const serverUrl = "https://api.asmr-200.com";
    let username: string | null = null;
    let playlistWork = createKikoeruWork("个人列表作品");
    const snapshot = () => ({ username, syncedAt: "2026-11-05T08:00:00Z", playlists: [
      { id: "mine-1", name: "我的睡前列表", description: null, workCount: 1, owned: true, liked: false },
    ] });
    const { root, invoke } = installKikoeruBridge({
      work: createKikoeruWork("公共作品"), serverUrl,
      extra: (channel, payload) => {
        if (channel === channels.kikoeruAccounts) return username ? [{ serverUrl, username, hasSavedPassword: true }] : [];
        if (channel === channels.kikoeruConnect) {
          username = (payload as { username?: string }).username ?? username;
          return { root, probe: { online: true } };
        }
        if (channel === channels.kikoeruGetWork) return playlistWork;
        if (channel === channels.asmrPlaylistsGet || channel === channels.asmrPlaylistsSync) return snapshot();
        if (channel === channels.asmrPlaylistsWorks) return { items: [playlistWork], currentPage: 1, pageSize: 48, totalCount: 1, totalPages: 1 };
        return undefined;
      },
    });
    playlistWork = { ...playlistWork, id: `kikoeru:root-${root.id}:100002`, rootPaths: [`kikoeru:${serverUrl}`], metadataJson: { kikoeruWorkId: "100002" } };
    renderLibrary("ASMR.ONE");
    fireEvent.click(await asmrCatalog().findByRole("button", { name: "登录" }));
    expect(screen.getByLabelText("ASMR.ONE 用户名")).toHaveFocus();
    fireEvent.change(screen.getByLabelText("ASMR.ONE 用户名"), { target: { value: "test-listener" } });
    fireEvent.change(screen.getByLabelText("ASMR.ONE 密码"), { target: { value: "test-password" } });
    fireEvent.click(screen.getByRole("button", { name: "登录并连接 ASMR.ONE" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.asmrPlaylistsSync, { rootId: root.id, username: "test-listener" }));
    fireEvent.click(await screen.findByRole("button", { name: /我的睡前列表/ }));
    expect(await screen.findByRole("button", { name: "选择作品 个人列表作品" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "选择作品 公共作品" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "播放作品 个人列表作品" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruGetTracks, { rootId: root.id, workId: "100002" }));
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());
  });

  it.each(["listener", "different", null])("自动换线后使用新节点的实际账号 %s，忽略旧请求", async (username) => {
    const oldPath = "https://api.asmr-200.com";
    const newPath = "https://api.asmr-300.com";
    let finishOld!: () => void;
    const oldRequest = new Promise<void>((resolve) => { finishOld = resolve; });
    let switched = false;
    const { invoke, root } = installKikoeruBridge({
      work: createKikoeruWork("节点账号测试"), serverUrl: oldPath,
      extra: async (channel, payload) => {
        if (channel === channels.settingsGet && payload === asmrAutoSelectSettingKey) return true;
        if (channel === channels.kikoeruConnect) {
          switched = true;
          return { root: { ...root, path: newPath } };
        }
        if (channel === channels.kikoeruAccounts) {
          if (!switched) {
            await oldRequest;
            return [{ serverUrl: oldPath, username: "listener" }];
          }
          return username ? [{ serverUrl: newPath, username }] : [];
        }
        if (channel === channels.asmrPlaylistsGet || channel === channels.asmrPlaylistsSync) {
          return { username, playlists: [] };
        }
      },
    });
    renderLibrary("ASMR.ONE");
    await screen.findByRole("button", { name: "选择作品 节点账号测试" });
    await act(async () => { finishOld(); await oldRequest; });
    const catalog = asmrCatalog();
    expect(catalog.getByRole("button", { name: username ? `账号：${username}` : "登录" })).toBeVisible();
    fireEvent.click(catalog.getByRole("button", { name: "在线列表" }));
    const playlists = within(screen.getByRole("region", { name: "ASMR.ONE 播放列表" }));
    if (username) {
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.asmrPlaylistsGet, { rootId: root.id, username }));
      expect(playlists.queryByRole("button", { name: "登录 ASMR.ONE" })).toBeNull();
    } else {
      expect(await playlists.findByRole("button", { name: "登录 ASMR.ONE" })).toBeVisible();
      expect(invoke.mock.calls.some(([channel]) => channel === channels.asmrPlaylistsGet)).toBe(false);
    }
  });

  it("waits for automatic ASMR node selection before loading a catalog on startup", async () => {
    let root: LibraryRootSummary = {
      id: nextRootId++, type: "kikoeru", path: "https://api.asmr-200.com", name: "ASMR.ONE",
      workDirectoryDepth: 1, status: "available", lastScannedAt: null, lastSeenAt: null, lastError: null, workCount: 0,
    };
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === channels.libraryListRoots) return [root];
      if (channel === channels.settingsGet) return payload === asmrAutoSelectSettingKey ? true : null;
      if (channel === channels.kikoeruConnect) {
        await pending;
        root = { ...root, path: "https://api.asmr-300.com", name: "api.asmr-300.com" };
        return { root, probe: { online: true, version: null } };
      }
      if (channel === channels.kikoeruListWorks) return { items: [], currentPage: 1, pageSize: 50, totalCount: 0, totalPages: 1 };
      return [];
    });
    window.dlsitePlayer = { invoke: invoke as Window["dlsitePlayer"]["invoke"], on: vi.fn(() => vi.fn()) };
    render(<App />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruConnect, { rootId: root.id, serverUrl: "https://api.asmr-200.com" }));
    expect(invoke.mock.calls.some(([channel]) => channel === channels.kikoeruListWorks)).toBe(false);
    expect(within(screen.getByLabelText("资料库导航")).getByRole("button", { name: "在线库" })).toBeEnabled();
    await act(async () => { finish(); await pending; });
    expect(screen.getByRole("button", { name: "最近播放", pressed: true })).toBeVisible();
    openOnlineLibrary("ASMR.ONE");
    await screen.findByText("作品库还是空的");
    const status = asmrCatalog().getByTitle("api.asmr-300.com");
    expect(status).toHaveRole("status");
    expect(status).toBeVisible();
    expect(status).toHaveTextContent(/^已连接$/);
  });

  it.each(["直接切换", "先失败再登录", "登录后保存偏好失败"])("手选 ASMR.ONE 节点只在连接成功后关闭自动选择：%s", async mode => {
    const target = "https://api.asmr-300.com";
    const draft = mode !== "直接切换";
    const settingsWrites: boolean[] = [];
    const manualRequests: unknown[] = [];
    let connected = false;
    let autoSelect = false;
    let root: LibraryRootSummary = {
      id: nextRootId++, type: "kikoeru", path: "https://api.asmr-200.com", name: "ASMR.ONE",
      workDirectoryDepth: 1, status: "available", lastScannedAt: null, lastSeenAt: null, lastError: null, workCount: 0,
    };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === channels.libraryListRoots) return [root];
      if (channel === channels.settingsGet) return payload === asmrAutoSelectSettingKey ? autoSelect : null;
      if (channel === channels.settingsUpdate) {
        const { key, value } = payload as { key: string; value: boolean };
        if (key === asmrAutoSelectSettingKey) {
          settingsWrites.push(value);
          if (!value && (!connected || mode === "登录后保存偏好失败")) throw new Error("storage error");
          autoSelect = value;
        }
        return { ok: true };
      }
      if (channel === channels.kikoeruAsmrProbe) return [{ serverUrl: "https://api.asmr-300.com", status: "online", latencyMs: 35, checkedAt: new Date().toISOString() }];
      if (channel === channels.kikoeruConnect) {
        if ((payload as {serverUrl:string}).serverUrl === target) {
          manualRequests.push(payload);
          if (mode === "先失败再登录" && manualRequests.length === 1) throw new Error("offline");
          connected = true;
        }
        root = { ...root, path: (payload as { serverUrl: string }).serverUrl };
        return { root, probe: { online: true, version: null } };
      }
      if (channel === channels.kikoeruListWorks) return { items: [], currentPage: 1, pageSize: 50, totalCount: 0, totalPages: 1 };
      return [];
    });
    window.dlsitePlayer = { invoke: invoke as Window["dlsitePlayer"]["invoke"], on: vi.fn(() => vi.fn()) };
    renderLibrary("ASMR.ONE");
    await screen.findByText("作品库还是空的");
    fireEvent.click(asmrCatalog().getByRole("button", { name: "设置" }));
    await screen.findByText("35 ms");
    const checkbox = screen.getByRole("checkbox", { name: "自动选择延迟最低的 ASMR.ONE 节点" });
    await waitFor(() => expect(checkbox).not.toBeDisabled());
    fireEvent.click(checkbox);
    await waitFor(() => expect(checkbox).toBeChecked());
    if (draft) {
      fireEvent.change(screen.getByLabelText("ASMR.ONE 用户名"), {target:{value:"listener"}});
      fireEvent.change(screen.getByLabelText("ASMR.ONE 密码"), {target:{value:"test-password"}});
    }
    fireEvent.change(screen.getByLabelText("ASMR.ONE 节点"), { target: { value: target } });
    if (draft) {
      expect(settingsWrites).toEqual([true]);
      expect(manualRequests).toHaveLength(0);
      const submit = () => fireEvent.click(screen.getByRole("button",{name:"登录并连接 ASMR.ONE"}));
      submit();
      if (mode === "先失败再登录") {
        await waitFor(() => expect(manualRequests).toHaveLength(1));
        await waitFor(() => expect(screen.getByRole("button",{name:"登录并连接 ASMR.ONE"})).toBeEnabled());
        expect(checkbox).toBeChecked();
        expect(settingsWrites).toEqual([true]);
        submit();
      }
    }
    await waitFor(() => expect(settingsWrites).toEqual([true,false]));
    expect(connected).toBe(true);
    expect(autoSelect).toBe(mode === "登录后保存偏好失败");
    for (const request of manualRequests) expect(request).toEqual({
      rootId:root.id, serverUrl:target, manualAsmrNode:true,
      ...(draft ? {username:"listener", password:"test-password"} : {}),
    });
    if (mode === "登录后保存偏好失败") {
      expect(await screen.findByText(/已切换节点，但未能关闭自动选择/)).toBeVisible();
    }
  });

  it("lets an offline user change the server in settings and preserves the old address on failure", async () => {
    let root: LibraryRootSummary = {
      id: nextRootId++, type: "kikoeru", path: "http://old-nas.local:8080", name: "NAS",
      workDirectoryDepth: 1, status: "unreachable", lastScannedAt: null,
      lastSeenAt: null, lastError: "offline", workCount: 0,
    };
    let rejectConnection = true;
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === channels.libraryListRoots) return [root];
      if (channel === channels.libraryListWorks || channel === channels.collectionList) return [];
      if (channel === channels.settingsGet) return null;
      if (channel === channels.kikoeruListWorks) {
        return { items: [], currentPage: 1, pageSize: 50, totalCount: 0, totalPages: 1 };
      }
      if (channel === channels.kikoeruConnect) {
        if (rejectConnection) throw new Error("Error invoking remote method 'kikoeru:connect': KikoeruIpcError: KIKOERU_ERROR:offline:服务当前不可达");
        root = { ...root, path: (payload as { serverUrl: string }).serverUrl, status: "available" };
        return { root, probe: { version: "0.6.14", online: true } };
      }
      return null;
    });
    window.dlsitePlayer = { invoke: invoke as Window["dlsitePlayer"]["invoke"], on: vi.fn(() => vi.fn()) };
    renderLibrary("Kikoeru");
    await screen.findByText("作品库还是空的");
    fireEvent.click(screen.getByRole("button", { name: "服务器设置" }));
    fireEvent.click(screen.getByRole("button", { name: "编辑Kikoeru 服务器" }));
    expect(screen.getByLabelText("服务器地址")).toHaveValue(root.path);
    fireEvent.change(screen.getByLabelText("服务器地址"), { target: { value: "https://nas.example.test:8080" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("原地址未更改");
    expect(screen.getByRole("alert")).toHaveTextContent("服务当前不可达");
    expect(screen.queryByText(/Error invoking remote method|KikoeruIpcError|KIKOERU_ERROR/)).toBeNull();
    expect(screen.getByText("当前已保存：http://old-nas.local:8080")).toBeTruthy();
    expect(screen.getByLabelText("服务器地址")).toHaveValue("https://nas.example.test:8080");
    rejectConnection = false;
    fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    await screen.findByRole("button", { name: "服务器设置" });
    fireEvent.click(screen.getByRole("button", { name: "服务器设置" }));
    expect(screen.getByLabelText("已保存的Kikoeru 服务器")).toHaveValue("https://nas.example.test:8080");
    expect(invoke).toHaveBeenCalledWith(channels.kikoeruConnect, { rootId: root.id, serverUrl: "https://nas.example.test:8080", switchSource: true });
  });

  it("ASMR.ONE 翻页失败后保留原页，重试目标页成功前不显示已连接", async () => {
    const first = createKikoeruWork("第一页作品");
    const second = createKikoeruWork("第二页作品");
    let recover!: () => void;
    const pending = new Promise<void>((resolve) => { recover = resolve; });
    let retrying = false;
    const { invoke } = installKikoeruBridge({
      serverUrl: "https://api.asmr-200.com", work: first,
      extra: async (channel, payload) => {
        if (channel !== channels.kikoeruListWorks) return;
        const { page } = payload as { page: number };
        if (page === 2) {
          if (!retrying) throw new Error("KikoeruIpcError: KIKOERU_ERROR:offline:Kikoeru 请求失败：HTTP 522");
          await pending;
        }
        return { items: [page === 1 ? first : second], currentPage: page, pageSize: 50, totalCount: 51, totalPages: 2 };
      },
    });
    renderLibrary("ASMR.ONE");
    fireEvent.click(await screen.findByRole("button", { name: "下一页" }));
    expect(screen.getByText(/正在加载第 2 页/)).toBeVisible();
    expect(asmrCatalog().queryByText(/已连接/)).toBeNull();
    const warning = await screen.findByRole("alert", {}, { timeout: 3000 });
    expect(asmrCatalog().queryByText(/已连接/)).toBeNull();
    expect(warning).toHaveTextContent(/ASMR.ONE.*HTTP 522.*第 1 页缓存.*重试第 2 页/);
    expect(warning.closest(".library-page-header")).toBeNull();
    expect(warning).not.toHaveTextContent("Kikoeru");
    expect(screen.getByRole("button", { name: "1" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(asmrCatalog().getByRole("button", { name: "设置" }));
    openOnlineLibrary("ASMR.ONE");
    retrying = true;
    invoke.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "重试第 2 页" }));
    expect(screen.getByRole("button", { name: "选择作品 第一页作品" })).toBeVisible();
    expect(asmrCatalog().queryByText(/已连接/)).toBeNull();
    expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks, expect.objectContaining({ page: 2 }));
    await act(async () => { recover(); await pending; });
    expect(await screen.findByRole("button", { name: "选择作品 第二页作品" })).toBeVisible();
    expect(screen.getByRole("button", { name: "2" })).toHaveAttribute("aria-current", "page");
    expect(asmrCatalog().getByText("已连接")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("ASMR.ONE 节点测速失败时标明缓存，刷新成功后忽略之前的测速结果", async () => {
    const serverUrl = "https://api.asmr-200.com";
    const { invoke } = installKikoeruBridge({
      serverUrl, work: createKikoeruWork("上次加载的作品"),
      extra: (channel) => channel === channels.kikoeruAsmrProbe
        ? [{ serverUrl, status: "offline", latencyMs: null, checkedAt: new Date().toISOString() }] : undefined,
    });
    renderLibrary("ASMR.ONE");
    await screen.findByRole("button", { name: "选择作品 上次加载的作品" });
    fireEvent.click(asmrCatalog().getByRole("button", { name: "设置" }));
    await within(screen.getByLabelText("ASMR.ONE 节点延迟")).findByText("不可达");
    openOnlineLibrary("ASMR.ONE");
    expect(screen.getByRole("alert")).toHaveTextContent(/ASMR.ONE.*缓存/);
    expect(asmrCatalog().queryByText(/已连接/)).toBeNull();
    fireEvent.click(screen.getByRole("alert"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(asmrCatalog().queryByText(/已连接/)).toBeNull();
    fireEvent.click(asmrCatalog().getByRole("button", { name: "设置" }));
    await within(screen.getByLabelText("ASMR.ONE 节点延迟")).findByText("不可达");
    openOnlineLibrary("ASMR.ONE");
    fireEvent.click(screen.getByRole("button", { name: "重新连接" }));
    expect(await asmrCatalog().findByText("已连接")).toBeVisible();
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.kikoeruListWorks)).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(["当前", "未连接", "失败重试"])("移除自建连接只释放对应来源，保留其他地址与独立播放：%s", async mode => {
    const work = createKikoeruWork("移除测试");
    const active = "http://kikoeru.local:8888";
    const other = "http://old.invalid:19001";
    const target = mode === "未连接" ? other : active;
    let reject = mode === "失败重试";
    let saved = [active, other];
    const { invoke, root } = installKikoeruBridge({ work, extra(channel, payload) {
      if (channel === channels.kikoeruAccounts) return saved.map(serverUrl => ({ serverUrl, username: "", hasSavedPassword: false }));
      if (channel === "kikoeru:removeConnection") {
        if (reject) throw new Error("本机数据库忙");
        saved = saved.filter(url => url !== (payload as {serverUrl: string}).serverUrl);
        return saved.includes(active) ? [root] : [];
      }
    }});
    const { play, pause } = installStatefulMediaMocks();
    renderLibrary("Kikoeru");
    fireEvent.click(await screen.findByRole("button", { name: "播放作品 移除测试" }));
    await waitFor(() => expect(play).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", {name: "偏好设置"}));
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    const pauseCount = pause.mock.calls.length;
    click("移除Kikoeru 服务器");
    const select = screen.getByLabelText("要移除的 Kikoeru 连接");
    fireEvent.change(select, {target: {value: target}});
    click("确认移除");
    if (reject) {
      await screen.findByText(/移除失败/);
      expect(pause).toHaveBeenCalledTimes(pauseCount);
      expect(screen.getByLabelText("要移除的 Kikoeru 连接")).toHaveValue(target);
      reject = false;
      click("确认移除");
    }
    await waitFor(() => expect(screen.queryByRole("button", {name: "确认移除"})).toBeNull());
    const picker = screen.getByLabelText("已保存的Kikoeru 服务器");
    expect(within(picker).queryByRole("option", { name: target })).toBeNull();
    expect(within(picker).getByRole("option", { name: target === active ? other : active })).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith("kikoeru:removeConnection", {serverUrl:target});
    expect(invoke.mock.calls.some(([channel]) => channel === channels.kikoeruConnect || channel === channels.libraryClearRootIndex)).toBe(false);
    if (target === active) {
      await waitFor(() => expect(pause.mock.calls.length).toBeGreaterThan(pauseCount));
      openOnlineLibrary("Kikoeru");
      expect(await screen.findByRole("button", {name:"连接 Kikoeru"})).toBeVisible();
      expect(screen.queryByRole("button", { name: "选择作品 移除测试" })).toBeNull();
    } else {
      expect(picker).toHaveValue(active);
      expect(pause).toHaveBeenCalledTimes(pauseCount);
    }
  });

  it("隐藏 Kikoeru 入口时保留连接与当前音轨，重启后不自动加载该目录", async () => {
    const work = createKikoeruWork("入口开关");
    const { invoke, root } = installKikoeruBridge({ work });
    const { play, pause } = installStatefulMediaMocks();
    const app = renderLibrary("Kikoeru");
    fireEvent.click(await screen.findByRole("button", { name: "播放作品 入口开关" }));
    await waitFor(() => expect(play).toHaveBeenCalled());
    const pauseCalls = pause.mock.calls.length;
    const settings = () => fireEvent.click(screen.getByRole("button", { name: "偏好设置" }));
    const toggle = () => screen.getByRole("switch", { name: "显示 Kikoeru 入口" });
    settings();
    expect(toggle()).toBeChecked();
    fireEvent.click(toggle());
    expect(toggle()).not.toBeChecked();
    expect(screen.getByText("已应用修改")).toBeVisible();
    expect(screen.queryByLabelText("已保存的Kikoeru 服务器")).toBeNull();
    expect(within(screen.getByLabelText("资料库导航")).getByRole("button", { name: "在线库" })).toBeVisible();
    openOnlineLibrary("ASMR.ONE");
    expect(screen.getByRole("region", { name: "ASMR.ONE 作品库" })).toBeVisible();
    expect(screen.queryByRole("group", { name: "在线库来源" })).toBeNull();
    expect(pause).toHaveBeenCalledTimes(pauseCalls);
    app.unmount();

    invoke.mockClear();
    render(<App />);
    await waitFor(() => expect(screen.getByRole("button", { name: "最近播放", pressed: true })).toBeVisible());
    expect(screen.queryByRole("button", { name: "打开 Kikoeru" })).toBeNull();
    settings();
    await waitFor(() => expect(toggle()).toBeEnabled());
    expect(toggle()).not.toBeChecked();
    expect(invoke.mock.calls.some(([channel]) => channel === channels.kikoeruListWorks)).toBe(false);
    fireEvent.click(toggle());
    expect(screen.getByLabelText("已保存的Kikoeru 服务器")).toHaveValue(root.path);
    openOnlineLibrary("Kikoeru");
    expect(await screen.findByRole("button", { name: "选择作品 入口开关" })).toBeVisible();
    expect(invoke).not.toHaveBeenCalledWith(channels.kikoeruConnect, expect.anything());
  });

  it("关闭自建 Kikoeru 入口后仍能直接打开 ASMR.ONE", async () => {
    localStorage.setItem("desktop.lastOnlineLibrary", "kikoeru");
    localStorage.setItem("sidebar.showKikoeru", "false");
    const root = { type: "kikoeru", name: "NAS", workDirectoryDepth: 1, status: "available", workCount: 1 };
    const { invoke } = installKikoeruBridge({
      work: createKikoeruWork("公开作品"),
      extra: channel => channel === channels.libraryListRoots ? [
        { ...root, id: 1, path: "https://nas.example.test" },
        { ...root, id: 2, path: "https://api.asmr-300.com" },
      ] : undefined,
    });
    renderLibrary("ASMR.ONE");
    expect(await screen.findByRole("button", { name: "选择作品 公开作品" })).toBeVisible();
    expect(within(screen.getByLabelText("资料库导航")).getByRole("button", { name: "在线库" })).toHaveClass("active");
    expect(screen.getByRole("region", { name: "ASMR.ONE 作品库" })).toBeVisible();
    expect(screen.queryByRole("group", { name: "在线库来源" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Kikoeru" })).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith(channels.kikoeruListWorks, expect.objectContaining({ rootId: 1 }));
  });

  it("switches between warm NAS and ASMR catalogs without reconnecting or interrupting playback", async () => {
    const nas: LibraryRootSummary = {
      id: nextRootId++, type: "kikoeru", path: "https://my-nas.test", name: "My NAS",
      workDirectoryDepth: 1, status: "available", lastScannedAt: null,
      lastSeenAt: null, lastError: null, workCount: 0,
    };
    const asmr = { ...nas, id: nextRootId++, path: "https://api.asmr-300.com", name: "ASMR.ONE" };
    const nasWork = createKikoeruWork("NAS 作品", { id: `kikoeru:root-${nas.id}:100001` });
    const asmrWork = createKikoeruWork("ASMR 作品", { id: `kikoeru:root-${asmr.id}:100001` });
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === channels.libraryListRoots) return [asmr, nas];
      if (channel === channels.kikoeruAccounts) return [{ serverUrl: asmr.path, username: "listener", hasSavedPassword: true }];
      if (channel === channels.kikoeruListWorks || channel === channels.kikoeruGetWork) {
        const { rootId, page } = payload as { rootId: number; page: number };
        const work = rootId === nas.id ? nasWork : asmrWork;
        return channel === channels.kikoeruGetWork ? work
          : { items: [work], currentPage: page, pageSize: 50, totalCount: 51, totalPages: 2 };
      }
      if (channel === channels.kikoeruGetTracks) return createKikoeruTracks();
      if (channel === channels.playbackRememberWork) return { ok: true, lastPlayedAt: "2026-11-07T02:00:00Z" };
      return null;
    });
    window.dlsitePlayer = { invoke: invoke as Window["dlsitePlayer"]["invoke"], on: vi.fn(() => vi.fn()) };
    const { play, pause } = installStatefulMediaMocks();
    const { container } = renderLibrary("Kikoeru");
    await screen.findByRole("button", { name: "选择作品 NAS 作品" });
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "NAS 搜索" } });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks, expect.objectContaining({ rootId: nas.id, query: "NAS 搜索" })));
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "2" })).toHaveAttribute("aria-current", "page"));
    fireEvent.click(screen.getByRole("button", { name: "播放作品 NAS 作品" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.playbackRememberWork, expect.objectContaining({ rootId: nas.id })));
    expect(play).toHaveBeenCalled();
    const audio = container.querySelector("audio");
    const pauseCalls = pause.mock.calls.length;

    openOnlineLibrary("ASMR.ONE");
    expect(screen.getByRole("button", { name: "选择作品 ASMR 作品" })).toBeVisible();
    expect(screen.getByRole("button", { name: "账号：listener" })).toBeVisible();
    expect(screen.getByRole("searchbox")).toHaveValue("");
    expect(container.querySelector("audio")).toBe(audio);
    expect(pause).toHaveBeenCalledTimes(pauseCalls);

    const listCalls = invoke.mock.calls.filter(([channel]) => channel === channels.kikoeruListWorks).length;
    openOnlineLibrary("Kikoeru");
    expect(screen.getByRole("button", { name: "选择作品 NAS 作品" })).toBeVisible();
    expect(screen.getByRole("searchbox")).toHaveValue("NAS 搜索");
    expect(screen.getByRole("button", { name: "2" })).toHaveAttribute("aria-current", "page");
    openOnlineLibrary("ASMR.ONE");
    expect(screen.getByRole("button", { name: "账号：listener" })).toBeVisible();
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.kikoeruListWorks)).toHaveLength(listCalls);
    expect(invoke).not.toHaveBeenCalledWith(channels.kikoeruConnect, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith("kikoeru:probe", expect.anything());
    expect(invoke).toHaveBeenCalledWith(channels.playbackRememberWork, {
      rootId: nas.id, work: expect.objectContaining({ id: nasWork.id }),
    });
  });

  it.each([
    ["https://audio.example.test/kikoeru", "https://audio.example.test/kikoeru"],
    ["192.168.1.5:8080", "http://192.168.1.5:8080"],
  ])("connects only the self-hosted address entered on first use (%s)", async (input, serverUrl) => {
    const { invoke } = installKikoeruBridge({ work: createKikoeruWork("示例作品"),
      extra: async (channel) => channel === channels.libraryListRoots ? [] : undefined });
    render(<App />);
    const navigation = within(screen.getByLabelText("资料库导航"));
    await waitFor(() => expect(navigation.getByRole("button", { name: "播放列表" })).toHaveClass("active"));
    fireEvent.click(await screen.findByRole("button", { name: "连接 Kikoeru" }));
    expect(screen.getByLabelText("服务器地址")).toHaveValue("");
    expect(invoke.mock.calls.some(([channel]) => channel === channels.kikoeruConnect)).toBe(false);
    fireEvent.change(screen.getByLabelText("服务器地址"), { target: { value: input } });
    fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruConnect, { serverUrl }));
  });

  it("does not restore a retired remote root on startup", async () => {
    const remoteRoot: LibraryRootSummary = {
      id: nextRootId++,
      type: "remote",
      path: "http://legacy-nas.local:3000",
      name: "Legacy NAS",
      workDirectoryDepth: 1,
      status: "available",
      lastScannedAt: "2026-07-15T00:00:00.000Z",
      lastSeenAt: "2026-07-15T00:00:00.000Z",
      lastError: null,
      workCount: 12,
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === channels.libraryListRoots) return [remoteRoot];
      if (channel === channels.libraryListWorks || channel === channels.collectionList) return [];
      if (channel === channels.settingsGet) return null;
      if (channel === channels.kikoeruConnect) return null;
      return null;
    });
    window.dlsitePlayer = {
      invoke: invoke as Window["dlsitePlayer"]["invoke"],
      on: vi.fn(() => vi.fn()),
    };

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "最近播放", pressed: true })).toBeVisible();
    });
    expect(screen.queryByRole("button", { name: "旧版 NAS" })).toBeNull();
    expect(invoke.mock.calls.some(([channel]) => channel === "library:syncRemote")).toBe(false);
  });

  it("从侧栏进入最近播放时刷新作品、排除未播放内容并按播放时间排序", async () => {
    const recentWork = (id: string, title: string, lastPlayedAt: string): LibraryWorkSummary => ({
      id,
      sourceType: "generic_folder",
      externalId: id,
      rjCode: null,
      workKind: "folder",
      language: "ja",
      creator: null,
      title,
      coverPath: null,
      rootPaths: [`/library/${id}`],
      audioCount: 1,
      imageCount: 0,
      videoCount: 0,
      hasSubtitles: false,
      progress: 0,
      lastPlayedAt,
      mediaFiles: [],
      subtitleFiles: [],
      metadataJson: null,
    });
    const staleRemoteWork: LibraryWorkSummary = {
      ...recentWork("stale-remote", "僵尸旧源作品", "2026-07-18T08:00:00.000Z"),
      rootPaths: ["/Volumes/ExampleArchive/stale-remote"],
      progress: 0.8,
    };
    const olderWork = recentWork("older", "A 较早播放", "2026-07-16T08:00:00.000Z");
    const newestWork = recentWork("newest", "Z 最近播放", "2026-07-17T08:00:00.000Z");
    const unplayedLocalWork: LibraryWorkSummary = {
      ...recentWork("unplayed-local", "尚未播放的本地作品", ""),
      lastPlayedAt: null,
    };
    const unplayedRemoteWork = createKikoeruWork("尚未播放的远程作品", { lastPlayedAt: null });
    let listWorksCalls = 0;

    installKikoeruBridge({
      work: createKikoeruWork("Kikoeru 导航占位作品"),
      extra: async (channel) => {
        if (channel !== channels.libraryListWorks) return undefined;
        listWorksCalls += 1;
        return listWorksCalls === 1
          ? [staleRemoteWork, olderWork, newestWork, unplayedLocalWork, unplayedRemoteWork]
          : [olderWork, newestWork, unplayedLocalWork, unplayedRemoteWork];
      },
    });

    renderLibrary("Kikoeru");

    await screen.findByRole("button", { name: "选择作品 Kikoeru 导航占位作品" });
    await waitFor(() => expect(listWorksCalls).toBe(1));
    const navigation = within(screen.getByLabelText("资料库导航"));
    expect(navigation.getByRole("button", { name: "在线库" })).toHaveClass("active");
    expect(navigation.getByRole("button", { name: "播放列表" })).not.toHaveClass("active");

    expect(screen.queryByLabelText("资料来源")).not.toBeInTheDocument();
    fireEvent.click(navigation.getByRole("button", { name: "播放列表" }));

    await waitFor(() => expect(listWorksCalls).toBe(2));
    const recentRegion = screen.getByRole("region", { name: "最近播放" });
    await within(recentRegion).findByText("Z 最近播放");
    expect(within(recentRegion).queryByText("僵尸旧源作品")).toBeNull();
    expect(within(recentRegion).queryByText("尚未播放的本地作品")).toBeNull();
    expect(within(recentRegion).queryByText("尚未播放的远程作品")).toBeNull();
    expect(screen.queryByRole("button", { name: /清除待同步作品/ })).toBeNull();
    expect(navigation.queryByRole("button", { name: "全部作品" })).toBeNull();
    expect(navigation.getByRole("button", { name: "播放列表" })).toHaveClass("active");
    expect(navigation.getByRole("button", { name: "在线库" })).not.toHaveClass("active");
    expect(
      Array.from(recentRegion.querySelectorAll(".work-card strong")).map((node) => node.textContent),
    ).toEqual(["Z 最近播放", "A 较早播放"]);
  });

  it.each(["本地音声", "播放列表"])("does not let a delayed automatic connection override explicit %s navigation", async (destination) => {
    const root: LibraryRootSummary = {
      id: nextRootId++,
      type: "kikoeru",
      path: "https://kikoeru.example.test",
      name: "kikoeru.example.test",
      workDirectoryDepth: 1,
      status: "available",
      lastScannedAt: null,
      lastSeenAt: "2026-07-16T00:00:00.000Z",
      lastError: null,
      workCount: 0,
    };
    let resolveRoots!: (roots: LibraryRootSummary[]) => void;
    const rootsPromise = new Promise<LibraryRootSummary[]>((resolve) => { resolveRoots = resolve; });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === channels.libraryListRoots) return rootsPromise;
      if (channel === channels.libraryListWorks || channel === channels.collectionList) return [];
      if (channel === channels.settingsGet) return null;
      return null;
    });
    window.dlsitePlayer = {
      invoke: invoke as Window["dlsitePlayer"]["invoke"],
      on: vi.fn(() => vi.fn()),
    };

    render(<App />);
    expect(within(screen.getByLabelText("资料库导航")).getByRole("button", { name: "在线库" })).toBeEnabled();
    fireEvent.click(within(screen.getByLabelText("资料库导航")).getByRole("button", { name: destination }));

    await act(async () => {
      resolveRoots([root]);
      await rootsPromise;
    });

    await waitFor(() => {
      expect(within(screen.getByLabelText("资料库导航")).getByRole("button", { name: destination })).toHaveClass("active");
    });
  });

  it("adds works to custom collections and filters by collection", async () => {
    let collections = [{ id: 1, name: "睡前听", workIds: [] as string[] }];
    const works = [
      {
        id: "generic_folder:Local A",
        sourceType: "generic_folder",
        externalId: "Local A",
        rjCode: null,
        workKind: "folder",
        language: "zh",
        creator: null,
        title: "本地作品A",
        coverPath: null,
        audioCount: 1,
        imageCount: 0,
        videoCount: 0,
        hasSubtitles: false,
        progress: 0,
        mediaFiles: [],
        subtitleFiles: [],
        metadataJson: null,
      },
      {
        id: "generic_folder:Local B",
        sourceType: "generic_folder",
        externalId: "Local B",
        rjCode: null,
        workKind: "folder",
        language: "zh",
        creator: null,
        title: "本地作品B",
        coverPath: null,
        audioCount: 1,
        imageCount: 0,
        videoCount: 0,
        hasSubtitles: false,
        progress: 0,
        mediaFiles: [],
        subtitleFiles: [],
        metadataJson: null,
      },
    ];
    const invoke = vi.fn().mockImplementation(async (channel: string) => {
      if (channel === channels.libraryListWorks) {
        return works;
      }
      if (channel === channels.collectionList) {
        return collections;
      }
      if (channel === channels.collectionAddWork) {
        collections = [{ ...collections[0], workIds: ["generic_folder:Local A"] }];
        return { ok: true, added: true };
      }
      if (channel === channels.settingsGet) {
        return "/library";
      }
      return null;
    });
    window.dlsitePlayer = {
      invoke,
      on: vi.fn(() => vi.fn()),
    };

    renderLibrary("本机文件");

    await waitFor(() => expect(screen.getByText("本地作品A")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "管理列表 本地作品A" }));
    fireEvent.change(screen.getByLabelText("本地作品A 加入列表"), { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "将 本地作品A 加入所选列表" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(channels.collectionAddWork, {
        collectionId: 1,
        workId: "generic_folder:Local A",
      }),
    );

    openPlaylist("自建列表");
    fireEvent.click(await screen.findByRole("button", { name: "睡前听" }));

    expect(screen.getByText("本地作品A")).toBeTruthy();
    expect(screen.queryByText("本地作品B")).toBeNull();
  });

  it("支持批处理的桌面端只发送一次作品编号并汇总结果", async () => {
    const works = ["A", "B"].map(id => createKikoeruWork(id, {
      id: "local:" + id, sourceType: "local", title: id, rootPaths: ["/library/" + id],
    }));
    const invoke = vi.fn(async (channel: string) => {
      if (channel === channels.libraryListWorks) return works;
      if (channel === channels.collectionList) return [{ id: 9, name: "批量列表", workIds: ["local:B"] }];
      return [];
    });
    const batch = vi.fn().mockResolvedValue({ added: 1, existing: 1, failed: 0 });
    window.dlsitePlayer = { invoke: invoke as Window["dlsitePlayer"]["invoke"], on: vi.fn(), addCollectionWorks: batch };
    renderLibrary("本机文件");
    fireEvent.click(await screen.findByRole("button", { name: /批量收藏/ }));
    fireEvent.click(within(screen.getByRole("region", { name: "作品库" })).getByRole("button", { name: "批量列表" }));
    expect(await screen.findByText("批量收藏完成，新增 1 部，已有 1 部，失败 0 部。")).toBeVisible();
    expect(batch).toHaveBeenCalledExactlyOnceWith(9, ["local:A", "local:B"]);
    expect(invoke.mock.calls.some(([channel]) => channel === channels.collectionAddWork)).toBe(false);
  });

  it("批量收藏区分新加入、重复提交和失败的作品", async () => {
    const works = ["A", "B", "C"].map((id) => createKikoeruWork(id, {
      id: `local:${id}`, sourceType: "local", rootPaths: [`/library/${id}`],
    }));
    const saved = new Set(["local:B"]);
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === channels.libraryListWorks) return works;
      if (channel === channels.collectionList) return [{ id: 9, name: "批量列表", workIds: [...saved] }];
      if (channel === channels.collectionAddWork) {
        const id = (payload as { workId: string }).workId;
        if (id === "local:C") throw new Error("写入失败");
        const added = !saved.has(id);
        saved.add(id);
        return { ok: true, added };
      }
      return [];
    });
    window.dlsitePlayer = { invoke: invoke as Window["dlsitePlayer"]["invoke"], on: vi.fn() };
    renderLibrary("本机文件");
    for (const expected of ["新增 1 部，已有 1 部，失败 1 部。", "新增 0 部，已有 2 部，失败 1 部。"]) {
      fireEvent.click(await screen.findByRole("button", { name: /批量收藏/ }));
      fireEvent.click(within(screen.getByRole("region", { name: "作品库" })).getByRole("button", { name: "批量列表" }));
      expect(await screen.findByText(`批量收藏完成，${expected}`)).toBeVisible();
    }
  });

  it("在自建列表目录右键管理时保留目录，取消不删除，确认只删除目标列表", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === channels.libraryListWorks || channel === channels.libraryListRoots || channel === channels.favoriteList) return [];
      if (channel === channels.collectionList) return [{ id: 3, name: "当前列表", workIds: [] }, { id: 4, name: "睡前听", workIds: ["missing"] }];
      if (channel === channels.collectionDelete) return { ok: true };
      return null;
    });
    window.dlsitePlayer = { isTauri: true, invoke: invoke as Window["dlsitePlayer"]["invoke"], on: vi.fn(() => vi.fn()) };
    render(<App />);
    openPlaylist("自建列表");
    const directory = screen.getByRole("region", { name: "自建列表" });
    const current = await within(directory).findByRole("button", { name: "当前列表" });
    const target = within(directory).getByRole("button", { name: "睡前听" });
    const open = (action: string) => {
      expect(fireEvent.contextMenu(target)).toBe(false);
      expect(directory).toBeVisible();
      fireEvent.click(screen.getByRole("menuitem", { name: action }));
    };
    open("重命名");
    expect(screen.getByLabelText("列表名称")).toHaveValue("睡前听");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(screen.getByRole("button", { name: "收起侧边栏" }));
    open("删除列表");
    const dialog = screen.getByRole("alertdialog", { name: /睡前听/ });
    expect(within(dialog).getByRole("button", { name: "取消" })).toHaveFocus();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(invoke).not.toHaveBeenCalledWith(channels.collectionDelete, expect.anything());
    open("删除列表");
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(target).not.toBeInTheDocument());
    expect(invoke).toHaveBeenCalledWith(channels.collectionDelete, { collectionId: 4 });
    expect(current).toBeVisible();
    expect(within(directory).getByRole("button", { name: "自建列表", pressed: true })).toBeVisible();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("manages only the selected custom list, retaining failed edits and requiring delete confirmation", async () => {
    let failedRename = false;
    let failedDelete = false;
    const invoke = vi.fn(async (channel: string, _payload?: unknown) => {
      if (channel === channels.libraryListWorks || channel === channels.libraryListRoots) return [];
      if (channel === channels.collectionList) return [{ id: 3, name: "旧名称", workIds: ["missing"] }, { id: 4, name: "另一列表", workIds: [] }];
      if (channel === channels.collectionRename) {
        if (!failedRename) { failedRename = true; throw new Error("改名失败"); }
        return { ok: true };
      }
      if (channel === channels.collectionDelete) {
        if (!failedDelete) { failedDelete = true; return { ok: false }; }
        return { ok: true };
      }
      return null;
    });
    window.dlsitePlayer = { invoke: invoke as Window["dlsitePlayer"]["invoke"], on: vi.fn(() => vi.fn()) };
    render(<App />);
    openPlaylist("自建列表");
    fireEvent.click(await screen.findByRole("button", { name: "旧名称" }));
    const manage = () => fireEvent.click(screen.getByRole("button", { name: "管理列表" }));
    manage();
    const input = screen.getByLabelText("列表名称");
    const rename = screen.getByRole("button", { name: "重命名" });
    expect(rename).toBeDisabled();
    fireEvent.change(input, { target: { value: "  " } });
    expect(rename).toBeDisabled();
    fireEvent.change(input, { target: { value: " 新名称 " } });
    fireEvent.click(rename);
    expect(await screen.findByText("改名失败")).toBeVisible();
    expect(input).toHaveValue(" 新名称 ");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByRole("heading", { name: "新名称" })).toBeVisible();
    expect(invoke).toHaveBeenCalledWith(channels.collectionRename, { collectionId: 3, name: "新名称" });
    manage();
    fireEvent.click(screen.getByRole("button", { name: "删除列表" }));
    const dialog = screen.getByRole("alertdialog", { name: /新名称/ });
    expect(dialog).toHaveTextContent("包括当前未显示的作品");
    expect(within(dialog).getByRole("button", { name: "取消" })).toHaveFocus();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(invoke).not.toHaveBeenCalledWith(channels.collectionDelete, expect.anything());
    manage();
    fireEvent.click(screen.getByRole("button", { name: "删除列表" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    expect(await screen.findByText("列表更新失败，请重试。")).toBeVisible();
    expect(screen.getByRole("heading", { name: "新名称" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(invoke).toHaveBeenCalledWith(channels.collectionDelete, { collectionId: 3 });
    const directory = within(screen.getByRole("region", { name: "自建列表" }));
    expect(directory.queryByRole("button", { name: "新名称" })).toBeNull();
    expect(directory.getByRole("button", { name: "另一列表" })).toBeVisible();
    expect(screen.getByText("已删除列表「新名称」")).toBeVisible();
    expect(directory.getByRole("button", { name: "自建列表", pressed: true })).toBeVisible();
    expect(screen.queryByRole("button", { name: "管理列表" })).toBeNull();
  });

  it("在自建列表目录创建后进入新列表，返回目录可继续管理", async () => {
    let collections = [] as Array<{ id: number; name: string; workIds: string[] }>;
    const invoke = vi.fn().mockImplementation(async (channel: string, payload?: { name?: string }) => {
      if (channel === channels.libraryListWorks) {
        return [];
      }
      if (channel === channels.collectionList) {
        return collections;
      }
      if (channel === channels.collectionCreate) {
        collections = [{ id: 7, name: payload?.name ?? "", workIds: [] }];
        return collections[0];
      }
      if (channel === channels.settingsGet) {
        return "/library";
      }
      return null;
    });
    window.dlsitePlayer = {
      invoke,
      on: vi.fn(() => vi.fn()),
    };

    render(<App />);

    const nav = within(screen.getByLabelText("资料库导航"));
    expect(nav.queryByRole("button", { name: "新建列表" })).toBeNull();
    openPlaylist("自建列表");
    const directory = within(screen.getByRole("region", { name: "自建列表" }));
    fireEvent.click(directory.getByRole("button", { name: "新建列表" }));
    fireEvent.change(directory.getByLabelText("新列表名称"), { target: { value: "睡前收藏" } });
    fireEvent.click(directory.getByRole("button", { name: "创建" }));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.collectionCreate, { name: "睡前收藏" }));
    expect(await screen.findByRole("heading", { name: "睡前收藏" })).toBeVisible();
    expect(nav.getByRole("button", { name: "播放列表", current: "page" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "返回自建列表" }));
    expect(await screen.findByRole("button", { name: "睡前收藏" })).toBeVisible();
    expect(screen.getByRole("button", { name: "管理睡前收藏" })).toBeVisible();
  });

  it.each([
    ["Kikoeru", "http://kikoeru.local:8888"],
    ["ASMR.ONE", "https://api.asmr-200.com"],
  ] as const)("%s 一键筛选带字幕作品，再点恢复全部，保留排序", async (source, serverUrl) => {
    const work = createKikoeruWork("雨夜");
    const other = createKikoeruWork("雨声", { hasSubtitles: false, externalId: "RJ01000002", metadataJson: { kikoeruWorkId: "100002" } });
    const { invoke, root } = installKikoeruBridge({
      work, serverUrl,
      extra(channel, payload) {
        if (channel !== channels.kikoeruListWorks) return;
        const items = (payload as { subtitle: string }).subtitle === "with" ? [work] : [work, other];
        return { items, currentPage: 1, pageSize: 50, totalCount: items.length, totalPages: 1 };
      },
    });
    renderLibrary(source);
    await screen.findByText("雨声");
    fireEvent.change(screen.getByRole("combobox", { name: "排序" }), { target: { value: "rating" } });
    fireEvent.click(screen.getByRole("button", { name: "仅看字幕", pressed: false }));
    expect(screen.getByRole("button", { name: "仅看字幕", pressed: true })).toBeVisible();
    await waitFor(() => expect(screen.queryByText("雨声")).toBeNull());
    expect(await screen.findByText("雨夜")).toBeVisible();
    expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks,
      expect.objectContaining({ rootId: root.id, page: 1, sort: "rating", subtitle: "with" }));
    fireEvent.click(screen.getByRole("button", { name: "仅看字幕", pressed: true }));
    expect(screen.getByRole("button", { name: "仅看字幕", pressed: false })).toBeVisible();
    expect(await screen.findByText("雨声")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "排序" })).toHaveValue("rating");
  });

  it("combines tags outside the visible page with a search and keeps likes independent of selection", async () => {
    const tags = [{ id: 7, name: "旅行", count: 18 }, { id: 8, name: "治愈", count: 16 }];
    const { invoke, root } = installKikoeruBridge({
      work: createKikoeruWork("首页作品"),
      extra: (channel, payload) => {
        if (channel === channels.kikoeruListTags) return tags;
        if (channel === channels.kikoeruListWorks && (payload as { tagIds?: number[] }).tagIds) {
          return { items: [createKikoeruWork("交集作品")], currentPage: 1, pageSize: 50, totalCount: 1, totalPages: 1 };
        }
      },
    });
    renderLibrary("Kikoeru");
    await screen.findByText("首页作品");
    expect(invoke).not.toHaveBeenCalledWith(channels.kikoeruListTags, expect.anything());
    const button = (name: string | RegExp) => screen.getByRole("button", { name });
    fireEvent.click(button("标签"));
    fireEvent.click(await screen.findByRole("button", { name: "喜欢 旅行" }));
    expect(button("筛选 旅行")).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(button("筛选 旅行"));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByLabelText("当前标签筛选")).toBeNull();
    fireEvent.click(button("标签"));
    expect(button("取消喜欢 旅行")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(button(/^喜欢\s*1$/));
    expect(screen.queryByRole("button", { name: "筛选 治愈" })).toBeNull();
    fireEvent.click(button("筛选 旅行"));
    fireEvent.click(button(/^全部\s*2$/));
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索标签" }), { target: { value: "治" } });
    expect(screen.queryByRole("button", { name: "筛选 旅行" })).toBeNull();
    fireEvent.click(button("筛选 治愈"));
    fireEvent.click(button("应用筛选 (2)"));
    expect(await screen.findByText("交集作品")).toBeVisible();
    expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks,
      expect.objectContaining({ rootId: root.id, page: 1, tagIds: [7, 8] }));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "雨" } });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks,
      expect.objectContaining({ query: "雨", tagIds: [7, 8] })));
    fireEvent.click(button("仅看字幕"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks,
      expect.objectContaining({ query: "雨", tagIds: [7, 8], subtitle: "with" })));
    fireEvent.click(button("清除标签筛选 旅行"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks,
      expect.objectContaining({ query: "雨", tagIds: [8] })));
    fireEvent.click(button("清除标签筛选 治愈"));
    expect(screen.queryByLabelText("当前标签筛选")).toBeNull();
    expect(screen.getByRole("searchbox")).toHaveValue("雨");
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.kikoeruListTags)).toHaveLength(1);
  });

  it("ASMR.ONE 多选标签和关键词可叠加，喜欢与其他节点和自建库双向同步", async () => {
    const tags = [{ id: 56, name: "治愈" }, { id: 166, name: "短发 · ショートカット", searchName: "ショートカット" }];
    const setup = (serverUrl: string) => installKikoeruBridge({
      work: createKikoeruWork("测试音声"), serverUrl,
      extra: channel => channel === channels.kikoeruListTags
        ? serverUrl.startsWith("https:") ? tags : [{ id: 1, name: "治愈" }, { id: 56, name: "森林" }]
        : undefined,
    });
    const { invoke, root } = setup("https://api.asmr-200.com");
    const first = renderLibrary("ASMR.ONE");
    const button = (name: string) => screen.getByRole("button", { name });
    const open = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "标签" }));
      await screen.findByRole("button", { name: "筛选 治愈" });
    };
    await open();
    fireEvent.click(button("喜欢 治愈"));
    fireEvent.click(button("筛选 短发 · ショートカット"));
    fireEvent.click(button("筛选 治愈"));
    fireEvent.click(button("应用筛选 (2)"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks,
      expect.objectContaining({ rootId: root.id, page: 1, asmrTagNames: ["治愈", "ショートカット"] })));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "雨" } });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks,
      expect.objectContaining({ query: "雨", asmrTagNames: ["治愈", "ショートカット"] })));
    fireEvent.click(button("清除标签筛选 短发 · ショートカット"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks,
      expect.objectContaining({ query: "雨", asmrTagNames: ["治愈"] })));
    fireEvent.click(button("清空搜索"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks,
      expect.objectContaining({ tagId: 56 })));
    first.unmount();

    setup("https://api.asmr-300.com");
    const mirror = renderLibrary("ASMR.ONE");
    await open();
    expect(button("取消喜欢 治愈")).toHaveAttribute("aria-pressed", "true");
    mirror.unmount();
    setup("http://kikoeru.local:8888");
    const local = renderLibrary("Kikoeru");
    await open();
    expect(button("取消喜欢 治愈")).toHaveAttribute("aria-pressed", "true");
    expect(button("喜欢 森林")).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(button("取消喜欢 治愈"));
    fireEvent.click(button("喜欢 森林"));
    local.unmount();
    setup("https://api.asmr-200.com");
    renderLibrary("ASMR.ONE");
    await open();
    expect(button("喜欢 治愈")).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByText("森林")).toBeNull();
    expect(screen.getByRole("button", { name: /^喜欢\s*0$/ })).toBeVisible();
  });

  it("按原库还原旧版喜欢，只显示当前库有的标签，并保留隐藏的喜欢", async () => {
    const nas = { id: 301, type: "kikoeru", path: "http://nas.test", name: "NAS", status: "available",
      workDirectoryDepth: 1, workCount: 10, lastError: null, lastScannedAt: null, lastSeenAt: null };
    const asmr = { ...nas, id: 302, path: "https://api.asmr-200.com", name: "ASMR.ONE" };
    const localTags = [{ id: 1, name: "癒し" }, { id: 2, name: "ＡＳＭＲ" }, { id: 56, name: "森林" }];
    const onlineTags = [{ id: 56, name: "治愈", aliases: ["癒し", "Healing"] }, { id: 497, name: "asmr" },
      { id: 3, name: "雨声" }, { id: 4, name: "旅行" }];
    localStorage.setItem("asmr.favoriteTags.v1", "[56,3]");
    localStorage.setItem("kikoeru.favoriteTags.v1:http://nas.test", "[2]");
    const { invoke } = installKikoeruBridge({ work: createKikoeruWork("音声"), extra: (channel, payload) => {
      if (channel === channels.libraryListRoots) return [nas, asmr];
      if (channel === channels.kikoeruListTags) return (payload as { rootId: number }).rootId === nas.id ? localTags : onlineTags;
    } });
    const button = (name: string | RegExp) => screen.getByRole("button", { name });
    const first = renderLibrary("Kikoeru");
    fireEvent.click(await screen.findByRole("button", { name: "标签" }));
    fireEvent.click(await screen.findByRole("button", { name: /^喜欢\s*2$/ }));
    expect(button("取消喜欢 癒し")).toBeVisible();
    expect(button("取消喜欢 ＡＳＭＲ")).toBeVisible();
    expect(screen.queryByText("雨声")).toBeNull();
    expect(screen.queryByText("森林")).toBeNull();
    fireEvent.click(button("取消喜欢 癒し"));
    fireEvent.click(button("关闭标签筛选"));
    openOnlineLibrary("ASMR.ONE");
    fireEvent.click(button("标签"));
    expect(await screen.findByRole("button", { name: "取消喜欢 asmr" })).toBeVisible();
    expect(button("喜欢 治愈")).toBeVisible();
    expect(button("取消喜欢 雨声")).toBeVisible();
    expect(screen.queryByText("森林")).toBeNull();
    fireEvent.click(button("喜欢 治愈"));
    first.unmount();
    invoke.mockClear();
    localTags.push({ id: 90, name: "雨声" });
    renderLibrary("Kikoeru");
    fireEvent.click(await screen.findByRole("button", { name: "标签" }));
    fireEvent.click(await screen.findByRole("button", { name: /^喜欢\s*3$/ }));
    expect(button("取消喜欢 雨声")).toBeVisible();
    expect(button("取消喜欢 癒し")).toBeVisible();
    expect(invoke).not.toHaveBeenCalledWith(channels.kikoeruListTags, { rootId: asmr.id });
  });

  it("filters the full Kikoeru library from a detail tag with a numeric ID", async () => {
    const work = createKikoeruWork("标签筛选作品", {
      metadataJson: {
        kikoeruWorkId: "100001",
        circle: "メタサークル",
        voiceActors: ["声優A"],
        genres: ["ASMR"],
        tags: [{ id: 42, name: "ASMR" }],
      },
    });
    const filteredWork = createKikoeruWork("ASMR 筛选结果", {
      id: "kikoeru:root-test:100002:ASMR",
      externalId: "RJ01000002",
      rjCode: "RJ01000002",
      metadataJson: {
        kikoeruWorkId: "100002",
        circle: "筛选社团",
        voiceActors: ["声優B"],
        genres: ["ASMR"],
        tags: [{ id: 42, name: "ASMR" }],
      },
    });
    const { invoke, root } = installKikoeruBridge({
      work,
      extra: async (channel, payload) => {
        if (channel !== channels.kikoeruListWorks) return undefined;
        const tagId = (payload as { tagId?: number } | undefined)?.tagId;
        if (tagId !== 42) return undefined;
        return {
          items: [filteredWork],
          currentPage: 1,
          pageSize: 50,
          totalCount: 1,
          totalPages: 1,
        };
      },
    });

    renderLibrary("Kikoeru");

    await openKikoeruWorkDetails("标签筛选作品");
    expect(await screen.findByRole("button", { name: "播放音轨 track.mp3" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "按详情标签筛选 ASMR" }));

    expect(await screen.findByLabelText("当前标签筛选")).toHaveTextContent("ASMR");
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        channels.kikoeruListWorks,
        expect.objectContaining({ page: 1, rootId: root.id, tagId: 42 }),
      ),
    );
    expect(await screen.findByRole("button", { name: "选择作品 ASMR 筛选结果" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "作品详情" })).toBeNull();
    expect(screen.queryByRole("button", { name: "播放音轨 track.mp3" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "清除标签筛选 ASMR" }));
    await waitFor(() => expect(screen.queryByLabelText("当前标签筛选")).toBeNull());
  });

  it("opens a Kikoeru detail page on a single click without loading the first item in advance", async () => {
    const work = createKikoeruWork("单击详情作品");
    const { invoke } = installKikoeruBridge({ work });
    renderLibrary("Kikoeru");
    const card = await screen.findByRole("button", { name: "选择作品 单击详情作品" });
    expect(invoke).not.toHaveBeenCalledWith(channels.kikoeruGetWork, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(channels.kikoeruGetTracks, expect.anything());
    fireEvent.click(card);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruGetWork, expect.objectContaining({ workId: "100001" })));
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();

    expect(await screen.findByRole("region", { name: "作品详情" })).toBeVisible();
  });

  it("does not show the previous work's tracks after selecting another card", async () => {
    const firstWork = createKikoeruWork("第一部作品");
    const secondWork = createKikoeruWork("第二部作品", {
      id: "kikoeru:root-test:100002:second",
      externalId: "RJ01000002",
      rjCode: "RJ01000002",
      metadataJson: {
        kikoeruWorkId: "100002",
        circle: "第二社团",
        voiceActors: ["声優B"],
        genres: ["剧情"],
      },
    });
    const { invoke } = installKikoeruBridge({
      work: firstWork,
      extra: async (channel, payload) => {
        if (channel === channels.kikoeruListWorks) {
          return { items: [firstWork, secondWork], currentPage: 1, pageSize: 50, totalCount: 2, totalPages: 1 };
        }
        if (channel === channels.kikoeruGetWork && (payload as { workId?: string } | undefined)?.workId === "100002") {
          return secondWork;
        }
        if (channel === channels.kikoeruGetTracks && (payload as { workId: string }).workId === "100002") {
          const second = { ...createKikoeruTracks().mediaFiles[0], id: "second", relativePath: "second.mp3" };
          return createKikoeruTracks({ mediaFiles: [second] });
        }
        return undefined;
      },
    });

    renderLibrary("Kikoeru");

    await openKikoeruWorkDetails("第一部作品");
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(
      channels.kikoeruGetTracks,
      expect.objectContaining({ workId: "100001" }),
    ));
    expect(await screen.findByRole("button", { name: "播放音轨 track.mp3" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "返回作品库" }));
    await openKikoeruWorkDetails("第二部作品");
    expect(await screen.findByRole("button", { name: "播放音轨 second.mp3" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "播放音轨 track.mp3" })).toBeNull();
  });

  async function localEditor(save: (value: unknown) => Promise<void>, title = "旧标题", metadata = {}) {
    const work = createKikoeruWork(title, {
      id: "local:root-1:folder:album", sourceType: "local", rootPaths: ["/library/album"],
      metadataJson: { circle: "旧社团", ...metadata },
    });
    const read = vi.fn(async () => [{ ...work }]);
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === channels.libraryListWorks) return read();
      if (channel === channels.libraryRefreshMetadata) return { updated: true };
      if (channel === channels.libraryListRoots || channel === channels.collectionList) return [];
      if (channel === channels.libraryUpdateWork) return save(payload);
      return null;
    });
    let metadataUpdated!: (payload: unknown) => void;
    window.dlsitePlayer = {
      invoke: invoke as Window["dlsitePlayer"]["invoke"],
      on(channel, listener) {
        if (channel === channels.libraryMetadataUpdated) metadataUpdated = listener;
        return () => {};
      },
    };
    render(<App />);
    openLocalLibrary("本机文件");
    const open = async () => fireEvent.click(await screen.findByRole("button", { name: "打开作品 " + (title.trim() || work.rjCode) }));
    await open();
    function edit(field = "标题") {
      fireEvent.click(screen.getByRole("button", { name: "编辑" + field }));
      return screen.getByRole("textbox", { name: "作品" + field });
    }
    function enter(value: string, field?: string) {
      const input = edit(field);
      fireEvent.change(input, { target: { value } });
      fireEvent.keyDown(input, { key: "Enter" });
    }
    return { open, edit, enter, read, id: work.id, work, metadataUpdated };
  }

  it.each([
    [{ localMetadataOverride: true }, "手改标题"],
    [{ localMetadataOverride: true, localCreatorOverride: false }, "同步标题"],
    [{}, "同步标题"],
  ] as const)("编辑作品作者后同步时仅保留旧版手改标题 %o", async (metadata, expected) => {
    const { enter, id, metadataUpdated } = await localEditor(vi.fn(), "手改标题", metadata);
    enter("新作者", "作者");
    await screen.findByRole("button", { name: "按详情社团筛选 新作者" });
    act(() => metadataUpdated({ id, title: "同步标题", metadataJson: { circle: "同步社团" } }));
    expect(screen.getByRole("heading", { name: expected })).toBeVisible();
    expect(screen.getByRole("button", { name: "按详情社团筛选 新作者" })).toBeVisible();
  });

  it("编辑作品时重开输入框不会撤销迟到的保存，成功后不重读全库", async () => {
    let finish!: () => void;
    const save = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const { edit, enter, read } = await localEditor(save);
    read.mockClear();
    enter("新标题");
    const second = edit();
    expect(second).toHaveValue("新标题");
    await act(async () => finish());
    fireEvent.blur(second);
    expect(save).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "返回作品库" }));
    expect(await screen.findByRole("button", { name: "打开作品 新标题" })).toBeVisible();
  });

  it("编辑作品失败的草稿跨返回保留，原位重试后同步更新社团筛选", async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error("写入失败")).mockResolvedValue(undefined);
    const { edit, enter, open } = await localEditor(save);
    enter("新作者", "作者");
    await screen.findByRole("button", { name: "重试保存作者" });
    fireEvent.click(screen.getByRole("button", { name: "返回作品库" }));
    await open();
    const draft = edit("作者");
    expect(draft).toHaveValue("新作者");
    fireEvent.blur(draft);
    expect(save).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "重试保存作者" }));
    expect(await screen.findByRole("button", { name: "按详情社团筛选 新作者" })).toBeVisible();
    expect(screen.queryByText(/作者未保存/)).toBeNull();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("编辑作品时较早的资料库读取保留刚写入的两个字段，失败后可放弃新草稿", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const { enter, read, work, edit } = await localEditor(save);
    let finish!: () => void;
    read.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve([{ ...work }]); }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "同步元数据" })); });
    enter("我的标题");
    enter("我的作者", "作者");
    await screen.findByRole("button", { name: "按详情社团筛选 我的作者" });
    await act(async () => finish());
    expect(screen.getByRole("heading", { name: "我的标题" })).toBeVisible();
    expect(screen.getByRole("button", { name: "按详情社团筛选 我的作者" })).toBeVisible();
    save.mockRejectedValueOnce(new Error("写入失败"));
    enter("上次的草稿");
    fireEvent.click(await screen.findByRole("button", { name: "放弃标题草稿" }));
    expect(edit()).toHaveValue("我的标题");
  });

  it("编辑作品时同一字段只排队最后一次意图，旧失败不会覆盖新选择", async () => {
    let reject!: () => void;
    const first = new Promise<void>((_, fail) => { reject = () => fail(new Error("旧写入失败")); });
    const save = vi.fn().mockReturnValueOnce(first).mockResolvedValue(undefined);
    const { enter, id } = await localEditor(save);
    enter("甲");
    enter("乙");
    enter("旧标题");
    enter("新作者", "作者");
    expect(save.mock.calls).toEqual([[{ stableId: id, title: "甲" }], [{ stableId: id, creator: "新作者" }]]);
    await act(async () => reject());
    expect(save).toHaveBeenCalledTimes(3);
    expect(save).toHaveBeenLastCalledWith({ stableId: id, title: "旧标题" });
    expect(screen.queryByText(/标题未保存/)).toBeNull();
    expect(screen.getByRole("button", { name: "按详情社团筛选 新作者" })).toBeVisible();
  });

  it("编辑作品时旧空白标题显示编号，清空标题不提交", async () => {
    const save = vi.fn();
    const { enter } = await localEditor(save, "　 ");
    expect(screen.getByRole("heading", { name: "RJ01000001" })).toBeVisible();
    enter("命名");
    await screen.findByRole("heading", { name: "命名" });
    enter("  ");
    expect(screen.getByRole("alert")).toHaveTextContent("标题不能为空");
    expect(screen.getByRole("heading", { name: "命名" })).toBeVisible();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it.each(["本机文件", "最近播放", "在听"])("本地作品详情筛选保留%s范围，不发起在线查询", async (view) => {
    const work = createKikoeruWork("本地筛选作品", {
      id: "local:root-1:folder:album", sourceType: "local", rootPaths: ["/library/album"],
      lastPlayedAt: "2026-07-16T00:00:00Z", metadataJson: { circle: "旧社团", genres: ["耳语"] },
    });
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === channels.libraryListWorks) return [{ ...work }];
      if (channel === channels.libraryListRoots) return [];
      if (channel === channels.collectionList) return [{ id: 8, name: "在听", workIds: [work.id] }];
      if (channel === channels.libraryRefreshMetadata) return { updated: false, reason: "fetch_failed" };
      if (channel === channels.libraryUpdateWork) {
        work.creator = (payload as { creator: string }).creator;
        work.metadataJson = { ...work.metadataJson, localMetadataOverride: true, localCreatorOverride: true };
      }
      return null;
    });
    window.dlsitePlayer = { invoke: invoke as Window["dlsitePlayer"]["invoke"], on: vi.fn() };
    render(<App />);
    const nav = within(screen.getByLabelText("资料库导航"));
    if (view === "本机文件") openLocalLibrary(view);
    else if (view === "在听") {
      openPlaylist("自建列表");
      fireEvent.click(await screen.findByRole("button", { name: "在听" }));
    } else openPlaylist("最近播放");
    fireEvent.click(await screen.findByRole("button", { name: "打开作品 本地筛选作品" }));
    if (view === "本机文件") {
      fireEvent.click(screen.getByRole("button", { name: "同步元数据" }));
      expect(await screen.findByText(/未取得作品元数据/)).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "编辑作者" }));
      const field = screen.getByRole("textbox", { name: "作品作者" });
      expect(field).toHaveValue("旧社团");
      fireEvent.change(field, { target: { value: "新作者" } });
      fireEvent.blur(field);
      expect(await screen.findByRole("button", { name: "按详情社团筛选 新作者" })).toBeVisible();
    }
    fireEvent.click(screen.getByRole("button", { name: "按详情标签筛选 耳语" }));
    expect(nav.getByRole("button", { name: view === "本机文件" ? "本地音声" : "播放列表" })).toHaveClass("active");
    if (view === "在听") expect(screen.getByRole("heading", { name: view })).toBeVisible();
    if (view === "最近播放") expect(screen.getByRole("button", { name: view, pressed: true })).toBeVisible();
    expect(screen.getByRole("searchbox", { name: "搜索作品" })).toHaveValue("耳语");
    expect(screen.getByRole("button", { name: "打开作品 本地筛选作品" })).toBeVisible();
    if (view === "本机文件") expect(screen.getByText(/· 新作者/)).toBeVisible();
    expect(invoke.mock.calls.some(([channel]) => channel === channels.kikoeruListWorks)).toBe(false);
  });

  it("ASMR 作品详情的声优筛选仍在原节点执行", async () => {
    const serverUrl = "https://api.asmr-200.com";
    const work = createKikoeruWork("节点筛选", { rootPaths: [`kikoeru:${serverUrl}`] });
    const { invoke, root } = installKikoeruBridge({ work, serverUrl });
    renderLibrary("ASMR.ONE");
    await openKikoeruWorkDetails("节点筛选");
    fireEvent.click(screen.getByRole("button", { name: "按详情声优筛选 声優A" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks,
      expect.objectContaining({ rootId: root.id, query: "声優A" })));
  });

  it("在线卡片更新音轨数，只有最近播放按来源显示和更新进度", async () => {
    const work = createKikoeruWork("在线进度", { audioCount: 0, mediaCountsKnown: false });
    const { invoke } = installKikoeruBridge({
      work,
      extra: (channel) => {
        if (channel === channels.libraryListWorks) return [
          { ...work, id: "kikoeru:root-999:100001", title: "其他来源", progress: 0.85 },
          { ...work, progress: 0.6, lastPlayedAt: "2026-07-16T00:00:00Z" },
        ];
        if (channel === channels.playbackSaveState) return { ok: true, progress: 0.75 };
        if (channel === channels.playbackRememberWork) return { ok: true, lastPlayedAt: "2026-07-16T01:00:00Z" };
      },
    });
    const { container } = renderLibrary("Kikoeru");
    const card = await screen.findByRole("button", { name: "选择作品 在线进度" });
    expect(card.querySelector(".recent-cover-progress, .fs-card-progress")).toBeNull();
    expect(card).toHaveTextContent("音轨数待加载");
    fireEvent.click(screen.getByRole("button", { name: "播放作品 在线进度" }));
    await waitFor(() => expect(card).toHaveTextContent("1 音频"));
    expect(screen.queryByRole("region", { name: "作品详情" })).toBeNull();
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.libraryListWorks)).toHaveLength(1);
    openPlaylist("最近播放");
    const recent = await screen.findByRole("button", { name: "打开作品 在线进度" });
    await waitFor(() => expect(recent).toHaveAccessibleDescription("播放进度 60%"));
    const audio = container.querySelector("audio")!;
    Object.defineProperty(audio, "duration", { value: 100, configurable: true });
    audio.currentTime = 75;
    fireEvent.pause(audio);
    await waitFor(() => expect(recent).toHaveAccessibleDescription("播放进度 75%"));
    expect(recent.querySelector(".recent-cover-progress")).toHaveStyle({ width: "75%" });
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.libraryListWorks)).toHaveLength(2);
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.kikoeruListWorks)).toHaveLength(1);
  });

  it("filters the library when a detail metadata chip is clicked", async () => {
    const work = createKikoeruWork("缓存作品", {
      metadataJson: {
        kikoeruWorkId: "100001",
        circle: "メタサークル",
        voiceActors: ["声優A"],
        genres: ["ASMR"],
        tags: ["ASMR"],
      },
    });
    const { invoke } = installKikoeruBridge({ work });

    renderLibrary("Kikoeru");

    await openKikoeruWorkDetails("缓存作品");
    fireEvent.click(screen.getByRole("button", { name: "按详情标签筛选 ASMR" }));

    expect(screen.getByRole("searchbox", { name: "搜索作品、社团、声优或标签" })).toHaveValue("ASMR");
    expect(screen.queryByRole("region", { name: "作品详情" })).toBeNull();
    expect(screen.getByRole("button", { name: "选择作品 缓存作品" })).toBeTruthy();
    await waitFor(() => expect(invoke.mock.calls.some(([channel, payload]) => {
      if (channel !== channels.kikoeruListWorks || !payload || typeof payload !== "object") return false;
      return (payload as { query?: string }).query === "ASMR" && !("tagId" in payload);
    })).toBe(true));
  });

  it("shows empty state when no library is loaded", async () => {
    window.dlsitePlayer = {
      invoke: vi.fn(),
      on: vi.fn(),
    };

    render(<App />);

    expect(await screen.findByRole("region", { name: "快速开始" })).toBeVisible();
  });

  it("does not crash in browser dev mode when the desktop bridge is unavailable", async () => {
    delete (window as Partial<Window>).dlsitePlayer;

    render(<App />);

    expect(await screen.findByRole("button", { name: "重新读取" })).toBeVisible();
    expect(screen.getByText("读取最近播放失败")).toBeVisible();
  });

  it("loads a selected subtitle file without showing loading status", async () => {
    const work = createKikoeruWork("字幕作品");
    const { invoke } = installKikoeruBridge({
      work,
      extra: async (channel) => {
        if (channel === channels.subtitleParse) {
          return [
            {
              startMs: 1000,
              endMs: 2000,
              sourceText: "こんにちは",
              translatedText: null,
              editedText: null,
            },
          ];
        }
        return undefined;
      },
    });

    renderLibrary("Kikoeru");

    await openKikoeruWorkDetails("字幕作品");
    await loadTrackSubtitle();

    expect(screen.queryByText(/^正在加载字幕/)).toBeNull();
    expect(screen.queryByRole("button", { name: "翻译字幕" })).toBeNull();
    expect(screen.queryByText(/^已加载 \d+ 条字幕/)).toBeNull();
    expect(invoke).toHaveBeenCalledWith(channels.subtitleParse, { path: "/library/RJ01000001/track.srt" });
  });

  it("still reports a subtitle load failure within the work detail", async () => {
    installKikoeruBridge({
      work: createKikoeruWork("字幕加载失败作品"),
      extra: async (channel) => {
        if (channel === channels.subtitleParse) throw new Error("字幕文件无法读取。");
        return undefined;
      },
    });

    renderLibrary("Kikoeru");
    await openKikoeruWorkDetails("字幕加载失败作品");
    await loadTrackSubtitle();

    const detail = within(screen.getByRole("region", { name: "作品详情" }));
    expect(await detail.findByText("字幕文件无法读取。")).toBeVisible();
  });

  it.each([false, true])("播放前手选字幕优先于自动匹配，解析是否延迟 %s", async (slow) => {
    const work = createKikoeruWork("手选字幕");
    const tracks = createKikoeruTracks();
    const chosen = { id: "manual", path: "/manual.srt", relativePath: "manual.srt", url: "file:///manual.srt" };
    tracks.mediaFiles[0].matchedSubtitle = tracks.subtitleFiles[0];
    tracks.subtitleFiles.push(chosen);
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const { invoke } = installKikoeruBridge({ work, tracks, extra: async (channel) => {
      if (channel !== channels.subtitleParse) return;
      if (slow) await pending;
      return [{ startMs: 0, endMs: 5000, sourceText: "手选台词" }];
    } });
    renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    fireEvent.click(await screen.findByRole("tab", { name: "字幕 2" }));
    fireEvent.click(screen.getByRole("button", { name: "加载字幕 manual.srt" }));
    if (!slow) await screen.findByText(/已选择 manual.srt/);
    fireEvent.click(screen.getByRole("tab", { name: "音轨 1" }));
    fireEvent.click(screen.getByRole("button", { name: "播放音轨 track.mp3" }));
    await act(async () => { finish(); await pending; });
    openSubtitleOverlayWindow();
    expect(openSubtitleSettings().getByRole("combobox")).toHaveValue(chosen.path);
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.subtitleParse))
      .toEqual([[channels.subtitleParse, { path: chosen.path }]]);
    expect(invoke).toHaveBeenCalledWith(channels.subtitleWindowUpdate, { text: "手选台词" });
  });

  it.each([false, true])("在播作品字幕和文件页同步显示读取、已选及重试，空文件保留原字幕，移动端 %s", async mobile => {
    const work = createKikoeruWork("字幕切换");
    const tracks = createKikoeruTracks();
    const first = tracks.subtitleFiles[0];
    tracks.mediaFiles[0].matchedSubtitle = first;
    tracks.subtitleFiles.push({ id: "new", path: "/new.srt", relativePath: "备用/new.srt", url: "/new.srt" });
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    let reads = 0;
    installKikoeruBridge({ work, tracks, extra: (channel, payload) => {
      if (channel !== channels.subtitleParse) return;
      if ((payload as { path: string }).path === "/new.srt" && ++reads === 1) return pending;
      return [{ startMs: 0, endMs: 1000, sourceText: "有效字幕" }];
    } });
    Object.assign(window.dlsitePlayer, { isTauri: true, isMobile: mobile, platform: mobile ? "ios" : "darwin" });
    installStatefulMediaMocks();
    renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    fireEvent.click(await screen.findByRole("button", { name: "播放音轨 track.mp3" }));
    fireEvent.click(screen.getByRole("tab", { name: "字幕 2" }));
    const original = await screen.findByRole("button", { name: "当前字幕 track.srt", pressed: true });
    const next = screen.getByRole("button", { name: "加载字幕 new.srt" });
    fireEvent.click(next);
    expect(next).toHaveAccessibleName("字幕 new.srt，读取中");
    expect(next).toHaveAttribute("aria-busy", "true");
    expect(original).toHaveTextContent("已选用");
    await act(async () => finish([]));
    expect(next).toHaveTextContent("无有效台词");
    expect(next).toHaveTextContent("重试");
    expect(next).toHaveAttribute("aria-pressed", "false");
    expect(original).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/没有可显示的台词/)).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "文件 3" }));
    const retry = screen.getByRole("button", { name: "字幕 new.srt 无有效台词，重试" });
    expect(retry).toHaveTextContent("无有效台词");
    fireEvent.click(retry);
    expect(await screen.findByRole("button", { name: "当前字幕 new.srt", pressed: true })).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "字幕 2" }));
    expect(screen.getByRole("button", { name: "当前字幕 new.srt", pressed: true })).toHaveTextContent("已选用");
    expect(screen.getByRole("button", { name: "加载字幕 track.srt", pressed: false })).toBeVisible();
    expect(screen.queryByText(/没有可显示的台词/)).toBeNull();
    expect(reads).toBe(2);
  });

  it("在播放页切换字幕文件不会打开浮窗，已开启的浮窗跟随切换", async () => {
    const work = createKikoeruWork("切换字幕");
    const tracks = createKikoeruTracks();
    const first = tracks.subtitleFiles[0];
    const second = { ...first, id: "second", path: "/second.srt", relativePath: "second.srt", url: "/second.srt" };
    tracks.mediaFiles[0].matchedSubtitle = first;
    tracks.subtitleFiles.push(second);
    const { invoke } = installKikoeruBridge({ work, tracks, extra: (channel, payload) => {
      if (channel === channels.subtitleParse) {
        const text = (payload as { path: string }).path === first.path ? "原字幕" : "备用字幕";
        return [{ startMs: 0, endMs: 5000, sourceText: text }];
      }
    } });
    renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    fireEvent.click(screen.getByRole("button", { name: "播放音轨 track.mp3" }));
    const files = openSubtitleSettings().getByRole("combobox", { name: "沉浸页字幕文件" });
    await waitFor(() => expect(files).toHaveValue(first.path));
    fireEvent.change(files, { target: { value: second.path } });
    await waitFor(() => expect(files).toHaveValue(second.path));
    expect(screen.getByRole("region", { name: "同步字幕" })).toHaveTextContent("备用字幕");
    expect(invoke).not.toHaveBeenCalledWith(channels.subtitleWindowShow);
    fireEvent.keyDown(document, { key: "Escape" });
    openSubtitleOverlayWindow();
    expect(invoke).toHaveBeenCalledWith(channels.subtitleWindowUpdate, { text: "备用字幕" });
    invoke.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "字幕设置" }));
    fireEvent.change(screen.getByLabelText("沉浸页字幕文件"), { target: { value: first.path } });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.subtitleWindowUpdate, { text: "原字幕" }));
    expect(invoke).not.toHaveBeenCalledWith(channels.subtitleWindowShow);
    expect(invoke).not.toHaveBeenCalledWith(channels.subtitleWindowHide);
  });

  it("字幕校准同时更新桌面浮窗和点句目标，防剧透开启后只显示已到达的台词", async () => {
    const work = createKikoeruWork("字幕时间校准");
    const tracks = createKikoeruTracks();
    tracks.mediaFiles[0].matchedSubtitle = tracks.subtitleFiles[0];
    const { invoke } = installKikoeruBridge({ work, tracks, extra: channel => {
      if (channel === channels.subtitleParse) return [
        { startMs: 0, endMs: 1000, sourceText: "第一句" },
        { startMs: 1000, endMs: 2000, sourceText: "第二句", translatedText: "Second line" },
      ];
    } });
    installStatefulMediaMocks();
    const { container } = renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    fireEvent.click(await screen.findByRole("button", { name: "播放音轨 track.mp3" }));
    fireEvent.click(await screen.findByRole("button", { name: "暂停" }));
    const audio = container.querySelector("audio")!;
    Object.defineProperty(audio, "duration", { value: 60, configurable: true });
    fireEvent.durationChange(audio);
    audio.currentTime = 1.2;
    openSubtitleOverlayWindow();
    const overlay = () => invoke.mock.calls.filter(([channel]) => channel === channels.subtitleWindowUpdate).at(-1)?.[1];
    await waitFor(() => expect(overlay()).toEqual({ text: "第二句\nSecond line" }));
    const settings = openSubtitleSettings();
    fireEvent.click(settings.getByLabelText("字幕延后 0.5 秒"));
    expect(audio.currentTime).toBe(1.2);
    expect(overlay()).toEqual({ text: "第一句" });
    fireEvent.click(settings.getByRole("switch", { name: /防剧透/ }));
    expect(screen.queryByText("第二句")).toBeNull();
    expect(screen.queryByText("Second line")).toBeNull();
    fireEvent.click(settings.getByRole("switch", { name: /防剧透/ }));
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByText("第二句"));
    expect(audio.currentTime).toBe(1.5);
    expect(overlay()).toEqual({ text: "第二句\nSecond line" });
    expect(screen.getByRole("button", { current: "time" })).toHaveTextContent("第二句");
  });

  it("拖动时播放页预览字幕，桌面浮窗继续跟随原音轨，取消或松手后两者重新对齐", async () => {
    const work = createKikoeruWork("拖动进度预览字幕");
    const tracks = createKikoeruTracks();
    tracks.mediaFiles[0].matchedSubtitle = tracks.subtitleFiles[0];
    const { invoke } = installKikoeruBridge({ work, tracks, extra: channel => {
      if (channel === channels.subtitleParse) return [
        { startMs: 0, endMs: 1000, sourceText: "原声第一句" },
        { startMs: 1000, endMs: 3000, sourceText: "原声第二句" },
        { startMs: 5000, endMs: 6000, sourceText: "拖动预览" },
        { startMs: 6000, endMs: 7000, sourceText: "松手目标" },
      ];
    } });
    Object.assign(window.dlsitePlayer, { isTauri: true, platform: "darwin" });
    installStatefulMediaMocks();
    const { container } = renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    fireEvent.click(await screen.findByRole("button", { name: "播放音轨 track.mp3" }));
    await screen.findByRole("button", { name: "暂停" });
    const audio = container.querySelector("audio")!;
    Object.defineProperty(audio, "duration", { value: 60, configurable: true });
    fireEvent.durationChange(audio);
    audio.currentTime = 0.4;
    fireEvent.timeUpdate(audio);
    openSubtitleOverlayWindow();
    fireEvent.click(screen.getByRole("button", { name: "打开正在播放详情" }));
    const current = () => screen.getByRole("button", { current: "time" });
    const updates = () => invoke.mock.calls.filter(([channel]) => channel === channels.subtitleWindowUpdate)
      .map(([, payload]) => payload);
    await waitFor(() => expect(updates().at(-1)).toEqual({ text: "原声第一句" }));
    expect(current()).toHaveTextContent("原声第一句");
    invoke.mockClear();

    const slider = screen.getByRole("slider", { name: "播放进度" });
    const pointer = (type: string) => fireEvent(slider, Object.assign(new MouseEvent(type, { bubbles: true }),
      { pointerId: 1, pointerType: "mouse", isPrimary: true }));
    const preview = () => {
      pointer("pointerdown");
      fireEvent.input(slider, { target: { value: "5.2" } });
      expect(current()).toHaveTextContent("拖动预览");
    };
    preview();
    expect(audio.paused).toBe(false);
    expect(audio.currentTime).toBe(0.4);
    expect(updates()).toEqual([]);
    audio.currentTime = 1.2;
    fireEvent.timeUpdate(audio);
    expect(updates()).toEqual([{ text: "原声第二句" }]);
    expect(current()).toHaveTextContent("拖动预览");
    pointer("pointercancel");
    expect(audio.currentTime).toBe(1.2);
    expect(current()).toHaveTextContent("原声第二句");
    expect(updates()).toEqual([{ text: "原声第二句" }]);

    preview();
    // Release on another cue before the next animation frame publishes a preview.
    fireEvent.input(slider, { target: { value: "6.2" } });
    expect(audio.currentTime).toBe(1.2);
    expect(updates()).toEqual([{ text: "原声第二句" }]);
    pointer("pointerup");
    expect(audio.currentTime).toBe(6.2);
    expect(audio.paused).toBe(false);
    expect(current()).toHaveTextContent("松手目标");
    expect(updates()).toEqual([{ text: "原声第二句" }, { text: "松手目标" }]);
  });

  it("同一句字幕快速关再开，上一轮的失败不会关闭新浮窗", async () => {
    const work = createKikoeruWork("字幕重开");
    const tracks = createKikoeruTracks();
    tracks.mediaFiles[0].matchedSubtitle = tracks.subtitleFiles[0];
    let failShow!: () => void;
    let failHide!: () => void;
    const { invoke } = installKikoeruBridge({ work, tracks, extra: (channel) => {
      if (channel === channels.subtitleParse) return [{ startMs: 0, endMs: 5000, sourceText: "同一句" }];
      if (channel === channels.subtitleWindowShow && !failShow) {
        return new Promise((_, reject) => { failShow = () => reject(new Error("old show")); });
      }
      if (channel === channels.subtitleWindowHide) {
        return new Promise((_, reject) => { failHide = () => reject(new Error("old hide")); });
      }
    } });
    installStatefulMediaMocks();
    renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    fireEvent.click(await screen.findByRole("button", { name: "播放音轨 track.mp3" }));
    fireEvent.click(await screen.findByRole("button", { name: "暂停" }));
    openSubtitleOverlayWindow();
    fireEvent.click(screen.getByRole("button", { name: "桌面字幕浮窗", pressed: true }));
    expect(invoke).toHaveBeenCalledWith(channels.subtitleWindowHide);
    openSubtitleOverlayWindow();
    await act(async () => { failHide(); failShow(); });
    expect(screen.getByRole("button", { name: "桌面字幕浮窗", pressed: true })).toBeVisible();
    expect(screen.queryByText(/字幕浮窗.*失败/)).toBeNull();
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.subtitleWindowHide)).toHaveLength(1);
  });

  it("字幕浮窗暂停时改字号再还原，首帧延迟失败不覆盖相同内容的新帧", async () => {
    const work = createKikoeruWork("暂停字幕改字号");
    const tracks = createKikoeruTracks();
    tracks.mediaFiles[0].matchedSubtitle = tracks.subtitleFiles[0];
    let failFirst!: () => void;
    const { invoke } = installKikoeruBridge({ work, tracks, extra: channel => {
      if (channel === channels.subtitleParse) return [{ startMs: 0, endMs: 5000, sourceText: "暂停时" }];
      if (channel === channels.subtitleWindowUpdate && !failFirst) {
        return new Promise((_, reject) => { failFirst = () => reject(new Error("old frame")); });
      }
    } });
    installStatefulMediaMocks();
    renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    fireEvent.click(await screen.findByRole("button", { name: "播放音轨 track.mp3" }));
    fireEvent.click(await screen.findByRole("button", { name: "暂停" }));
    openSubtitleOverlayWindow();
    const settings = openSubtitleSettings();
    fireEvent.click(settings.getByRole("radio", { name: "大" }));
    fireEvent.click(settings.getByRole("radio", { name: "中" }));
    fireEvent.keyDown(document, { key: "Escape" });
    await act(async () => failFirst());
    expect(screen.getByRole("button", { name: "桌面字幕浮窗", pressed: true })).toBeVisible();
    expect(invoke).not.toHaveBeenCalledWith(channels.subtitleWindowHide);
  });

  it("暂停时打开字幕浮窗、改字号、手动定位都立即同步并去重", async () => {
    const work = createKikoeruWork("静止字幕");
    const tracks = createKikoeruTracks();
    tracks.mediaFiles[0].matchedSubtitle = tracks.subtitleFiles[0];
    const { invoke } = installKikoeruBridge({ work, tracks, extra: (channel) => {
      // 文件内的顺序可能与实际播放顺序不同。
      if (channel === channels.subtitleParse) return [
        { startMs: 3000, endMs: 4000, sourceText: "跳转后" },
        { startMs: 1000, endMs: 2000, sourceText: "暂停时" },
      ];
    } });
    installStatefulMediaMocks();
    const { container } = renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    fireEvent.click(await screen.findByRole("button", { name: "播放音轨 track.mp3" }));
    fireEvent.click(await screen.findByRole("button", { name: "暂停" }));
    const audio = container.querySelector("audio")!;
    Object.defineProperty(audio, "duration", { value: 60, configurable: true });
    fireEvent.durationChange(audio);
    audio.currentTime = 1.5;
    invoke.mockClear();
    openSubtitleOverlayWindow();
    const updates = () => invoke.mock.calls.filter(([channel]) => channel === channels.subtitleWindowUpdate);
    expect(updates()).toEqual([[channels.subtitleWindowUpdate, { text: "暂停时" }]]);
    expect(invoke).toHaveBeenCalledWith(channels.subtitleWindowShow);
    fireEvent.timeUpdate(audio);
    expect(updates()).toHaveLength(1);
    const settings = openSubtitleSettings();
    fireEvent.click(settings.getByRole("radio", { name: "大" }));
    expect(updates().at(-1)?.[1]).toEqual({ style: { fontScale: "large" }, text: "暂停时" });
    fireEvent.click(settings.getByRole("radio", { name: "中" }));
    expect(updates().at(-1)?.[1]).toEqual({ text: "暂停时" });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("button", { name: "字幕设置" })).not.toHaveClass("active");
    const progress = screen.getByRole("slider", { name: "播放进度" });
    const currentLine = () => screen.getByRole("button", { current: "time" });
    const updateCount = updates().length;
    fireEvent.change(progress, { target: { value: "2.5" } });
    expect(updates()).toHaveLength(updateCount);
    expect(currentLine()).toHaveTextContent("暂停时");
    fireEvent.change(progress, { target: { value: "3" } });
    expect(updates().at(-1)?.[1]).toEqual({ text: "跳转后" });
    expect(currentLine()).toHaveTextContent("跳转后");
    fireEvent.change(progress, { target: { value: "2.5" } });
    expect(updates().at(-1)?.[1]).toEqual({ text: "暂停时" });
    expect(currentLine()).toHaveTextContent("暂停时");
    fireEvent.click(screen.getByRole("button", { name: "桌面字幕浮窗", pressed: true }));
    expect(invoke).toHaveBeenCalledWith(channels.subtitleWindowHide);
    expect(screen.getByRole("region", { name: "同步字幕" })).toHaveTextContent("跳转后");
    invoke.mockClear();
    audio.currentTime = 6;
    fireEvent.timeUpdate(audio);
    expect(updates()).toHaveLength(0);
  });

  it("syncs active subtitles to the overlay as audio time changes", async () => {
    const work = createKikoeruWork("时间轴作品");
    const { invoke } = installKikoeruBridge({
      work,
      extra: async (channel) => {
        if (channel === channels.subtitleParse) {
          return [
            {
              startMs: 1000,
              endMs: 2000,
              sourceText: "こんにちは",
              translatedText: null,
              editedText: null,
            },
          ];
        }
        return undefined;
      },
    });

    renderLibrary("Kikoeru");

    await openKikoeruWorkDetails("时间轴作品");
    fireEvent.click(screen.getByRole("button", { name: "播放音轨 track.mp3" }));
    await loadTrackSubtitle();
    openSubtitleOverlayWindow();

    const audio = document.querySelector("audio")!;
    Object.defineProperty(audio, "currentTime", { configurable: true, value: 1.5 });
    fireEvent.timeUpdate(audio);

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(channels.subtitleWindowUpdate, { text: "こんにちは" }),
    );
  });

  it("syncs existing subtitle edits to the overlay", async () => {
    const work = createKikoeruWork("字幕浮窗作品");
    const { invoke } = installKikoeruBridge({
      work,
      extra: async (channel) => {
        if (channel === channels.subtitleParse) {
          return [
            {
              startMs: 1000,
              endMs: 2000,
              sourceText: "こんにちは",
              translatedText: "你好",
              editedText: "您好",
            },
          ];
        }
        return undefined;
      },
    });

    renderLibrary("Kikoeru");

    await openKikoeruWorkDetails("字幕浮窗作品");
    fireEvent.click(screen.getByRole("button", { name: "播放音轨 track.mp3" }));
    await loadTrackSubtitle();
    openSubtitleOverlayWindow();

    const audio = document.querySelector("audio")!;
    Object.defineProperty(audio, "currentTime", { configurable: true, value: 1.5 });
    fireEvent.timeUpdate(audio);

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(channels.subtitleWindowUpdate, { text: "こんにちは\n您好" }),
    );
  });

  it("ignores the old translation-only preference and omits the mode selector", async () => {
    localStorage.setItem("subtitle.displayMode", "zh");
    const work = createKikoeruWork("字幕模式作品");
    const { invoke } = installKikoeruBridge({
      work,
      extra: async (channel) => {
        if (channel === channels.subtitleParse) {
          return [
            {
              startMs: 1000,
              endMs: 2000,
              sourceText: "こんにちは",
              translatedText: "你好",
              editedText: null,
            },
          ];
        }
        return undefined;
      },
    });

    renderLibrary("Kikoeru");

    await openKikoeruWorkDetails("字幕模式作品");
    fireEvent.click(screen.getByRole("button", { name: "播放音轨 track.mp3" }));
    await loadTrackSubtitle();

    openSubtitleSettings();
    expect(screen.queryByLabelText("字幕模式")).not.toBeInTheDocument();
    openSubtitleOverlayWindow();

    const audio = document.querySelector("audio")!;
    Object.defineProperty(audio, "currentTime", { configurable: true, value: 1.5 });
    fireEvent.timeUpdate(audio);

    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.subtitleWindowUpdate, { text: "こんにちは\n你好" }));
  });

  it("syncs subtitles using the selected font scale", async () => {
    const work = createKikoeruWork("字幕字号作品");
    const { invoke } = installKikoeruBridge({
      work,
      extra: async (channel) => {
        if (channel === channels.subtitleParse) {
          return [
            {
              startMs: 1000,
              endMs: 2000,
              sourceText: "こんにちは",
              translatedText: "你好",
              editedText: null,
            },
          ];
        }
        return undefined;
      },
    });

    renderLibrary("Kikoeru");

    await openKikoeruWorkDetails("字幕字号作品");
    fireEvent.click(screen.getByRole("button", { name: "播放音轨 track.mp3" }));
    await loadTrackSubtitle();

    const settings = openSubtitleSettings();
    const sizes = within(settings.getByRole("radiogroup", { name: "字幕字号" }));
    expect(sizes.queryByRole("button")).toBeNull();
    expect(sizes.getAllByRole("radio")).toHaveLength(3);
    expect(settings.getByRole("radio", { name: "中" })).toBeChecked();
    for (const [name, scale] of [["小", "small"], ["大", "large"]]) {
      const option = settings.getByRole("radio", { name });
      fireEvent.click(option);
      expect(option).toBeChecked();
      expect(screen.getByRole("region", { name: "同步字幕" })).toHaveAttribute("data-font-scale", scale);
    }
    expect(invoke).not.toHaveBeenCalledWith(channels.subtitleWindowShow);
    openSubtitleOverlayWindow();

    const audio = document.querySelector("audio")!;
    Object.defineProperty(audio, "currentTime", { configurable: true, value: 1.5 });
    fireEvent.timeUpdate(audio);

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(channels.subtitleWindowUpdate, {
        style: { fontScale: "large" },
        text: "こんにちは\n你好",
      }),
    );
    expect(localStorage.getItem("subtitle.fontScale")).toBe("large");
  });

  it("在线字幕加载完成时不抢走主动打开的队列，退出详情后恢复底栏小队列", async () => {
    const work = createKikoeruWork("在线字幕与队列");
    const tracks = createKikoeruTracks();
    tracks.mediaFiles[0].matchedSubtitle = tracks.subtitleFiles[0];
    tracks.mediaFiles.push({ type: "audio", path: "/second.mp3", url: "https://kikoeru.example.test/second.mp3", relativePath: "second.mp3" });
    tracks.audioCount = 2;
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    installKikoeruBridge({ work, tracks, extra: channel => channel === channels.subtitleParse ? pending : undefined });
    const { play } = installStatefulMediaMocks();
    const { container } = renderLibrary("Kikoeru");
    await openKikoeruWorkDetails(work.title!);
    fireEvent.click(screen.getByRole("button", { name: "播放音轨 track.mp3" }));
    await waitFor(() => expect(play).toHaveBeenCalled());
    const footer = within(container.querySelector("footer.player-bar")! as HTMLElement);
    const toggle = footer.getByRole("button", { name: "播放队列" });
    fireEvent.click(footer.getByRole("button", { name: "打开正在播放详情" }));
    expect(screen.queryByRole("region", { name: "当前作品队列" })).toBeNull();
    fireEvent.click(toggle);
    const queue = screen.getByRole("region", { name: "当前作品队列" });
    await act(async () => finish([{ startMs: 0, endMs: 2000, sourceText: "第一句字幕" }]));
    expect(screen.getByRole("region", { name: "当前作品队列" })).toBe(queue);
    expect(screen.queryByRole("region", { name: "同步字幕" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(toggle).toHaveFocus();
    expect(screen.getByRole("region", { name: "同步字幕" })).toHaveTextContent("第一句字幕");
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    fireEvent.click(toggle);
    expect(footer.getByRole("dialog", { name: "播放队列" })).toBeInTheDocument();
  });

  it("automatically loads matching subtitles on playback without showing status, editing or export controls", async () => {
    const work = createKikoeruWork("字幕自动加载作品");
    const tracks = createKikoeruTracks();
    tracks.mediaFiles[0].matchedSubtitle = tracks.subtitleFiles[0];
    installKikoeruBridge({
      work,
      tracks,
      extra: async (channel) => {
        if (channel === channels.subtitleParse) {
          return [
            {
              startMs: 1000,
              endMs: 2000,
              sourceText: "こんにちは",
              translatedText: "你好",
              editedText: null,
            },
          ];
        }

        return undefined;
      },
    });

    renderLibrary("Kikoeru");

    await openKikoeruWorkDetails("字幕自动加载作品");
    fireEvent.click(screen.getByRole("button", { name: "播放音轨 track.mp3" }));

    expect(screen.queryByText(/^正在加载字幕/)).toBeNull();
    const settings = openSubtitleSettings();
    await waitFor(() => expect(settings.getByRole("combobox")).toHaveValue(tracks.subtitleFiles[0].path));
    expect(screen.queryByText(/^已加载 \d+ 条字幕/)).toBeNull();
    expect(screen.queryByRole("region", { name: "字幕编辑" })).toBeNull();
    expect(screen.queryByRole("button", { name: "导出中文 SRT" })).toBeNull();
    expect(screen.queryByRole("button", { name: "导出双语 SRT" })).toBeNull();
  });
});
