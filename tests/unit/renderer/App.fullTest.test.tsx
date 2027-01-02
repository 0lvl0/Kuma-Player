import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../../../src/renderer/App";
import { openLocalLibrary, openPlaylist } from "./openLibrarySection";
import { openOnlineLibrary } from "./openOnlineLibrary";
import { resolveFavorites } from "../../../src/renderer/components/WorkFavorites";
import { channels } from "../../../src/main/ipc/channels";
import { asmrAutoSelectSettingKey } from "../../../src/shared/asmrServers";
import type { NativeAudio, NativeAudioState } from "../../../src/shared/nativeAudio";
import type { LibraryRootSummary, LibraryWorkSummary } from "../../../src/shared/types";

vi.mock("../../../src/renderer/components/MediaCacheSettings", () => ({ MediaCacheSettings: () => null }));

function root(id: number, path: string): LibraryRootSummary {
  return { id, path, type: "kikoeru", name: id === 31 ? "NAS" : "ASMR.ONE", status: "available",
    workDirectoryDepth: 1, workCount: 1, lastScannedAt: null, lastSeenAt: null, lastError: null };
}

function work(id: string, title: string, mediaType: "audio" | "video", serverUrl = "voice-comic://media/test"): LibraryWorkSummary {
  const file = { id: `${id}:media:1`, type: mediaType, path: `${serverUrl}/track`, relativePath: `${title}.${mediaType === "audio" ? "mp3" : "mp4"}`, url: `${serverUrl}/track` };
  return { id, title, sourceType: id.startsWith("kikoeru:") ? "kikoeru" : "manual", externalId: "100001", rjCode: "RJ01000001",
    workKind: "folder", language: "ja", creator: null, coverPath: null, rootPaths: serverUrl.startsWith("http") ? [serverUrl] : [],
    audioCount: mediaType === "audio" ? 1 : 0, videoCount: mediaType === "video" ? 1 : 0, imageCount: 0, hasSubtitles: true,
    progress: 0, lastPlayedAt: "2026-11-08T00:00:00Z", subtitleFiles: [], mediaFiles: [file],
    metadataJson: { provider: id.startsWith("kikoeru:") ? "kikoeru" : "voice-comic", kikoeruWorkId: "100001", lyric_status: "complete", work_name: title,
      voiceComicEditions: { [file.id]: "original" } } };
}

function installBridge({ savedRoots = true, loggedIn = true, autoSelect = false } = {}) {
  const nas = root(31, "http://192.168.1.20:8080"), asmr = root(32, "https://api.asmr-200.com");
  const nasWork = work("kikoeru:root-31:100001", "NAS 作品", "audio", nas.path);
  const asmrWork = work("kikoeru:root-32:100001", "ASMR 作品", "audio", asmr.path);
  const comic = work("voice-comic:test:work:100001", "漫画作品", "video");
  const roots = savedRoots ? [nas, asmr] : [];
  const remoteHistory = new Map([nasWork, asmrWork].map((item) => [item.id, item]));
  let accountAvailable = loggedIn;
  const snapshot = { username: "listener", syncedAt: "2026-11-08T00:00:00Z", playlists: [
    { id: "list-1", name: "收藏列表", description: null, workCount: 1, owned: false, liked: true },
  ] };
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    const request = payload as Record<string, unknown> | undefined;
    if (channel === channels.voiceComicGetConfig) return { configured: true, sourceId: "test", serviceUrl: "", hasToken: true };
    if (channel === channels.voiceComicListWorks) return [comic];
    if (channel === channels.voiceComicRecentWorks) return [comic];
    if (channel === channels.voiceComicRememberWork) return { lastPlayedAt: "2026-11-08T01:00:00Z" };
    if (channel === channels.libraryListRoots) return [...roots];
    if (channel === channels.libraryListWorks) return [...remoteHistory.values()];
    if (channel === channels.collectionList) return [];
    if (channel === channels.favoriteList) return [];
    if (channel === channels.favoriteSet) return { ok: true };
    if (channel === channels.settingsGet) return payload === asmrAutoSelectSettingKey ? autoSelect : payload === "voiceComic.enabled" ? true : null;
    if (channel === channels.settingsUpdate) return { ok: true };
    if (channel === channels.kikoeruAccounts) return accountAvailable ? [{ serverUrl: asmr.path, username: "listener", hasSavedPassword: true }] : [];
    if (channel === channels.kikoeruListWorks || channel === channels.kikoeruGetWork) {
      const item = request?.rootId === nas.id ? nasWork : asmrWork;
      return channel === channels.kikoeruGetWork ? item
        : { items: [item], currentPage: request?.page ?? 1, pageSize: 50, totalCount: 1, totalPages: 1 };
    }
    if (channel === channels.kikoeruGetTracks) {
      const item = request?.rootId === nas.id ? nasWork : asmrWork;
      return { mediaFiles: item.mediaFiles, subtitleFiles: [], audioCount: item.audioCount, imageCount: 0, videoCount: item.videoCount, hasSubtitles: false };
    }
    if (channel === channels.kikoeruConnect) {
      const selected = String(request?.serverUrl).includes("asmr") ? asmr : nas;
      if (request?.username) accountAvailable = true;
      const connected = { ...selected, path: String(request?.serverUrl) };
      const index = roots.findIndex((item) => item.id === selected.id);
      if (index < 0) roots.push(connected); else roots[index] = connected;
      return { root: connected, probe: { online: true, version: "test" } };
    }
    if (channel === channels.playbackRememberWork) {
      const remembered = { ...(request!.work as LibraryWorkSummary), lastPlayedAt: "2026-11-08T02:00:00Z" };
      remoteHistory.set(remembered.id, remembered);
      return { ok: true, lastPlayedAt: remembered.lastPlayedAt };
    }
    if (channel === channels.asmrPlaylistsGet || channel === channels.asmrPlaylistsSync) return snapshot;
    if (channel === channels.asmrPlaylistsWorks) return { items: [asmrWork], currentPage: 1, pageSize: 48, totalCount: 1, totalPages: 1 };
    if (channel === channels.kikoeruAsmrProbe) return [];
    if (channel === channels.playbackGetState) return { positionMs: 0 };
    if (channel === channels.mediaCacheResolve) return "http://127.0.0.1:45000/kuma/test/file." + (request?.type === "video" ? "mp4" : "mp3");
    return null;
  });
  window.dlsitePlayer = { supportsVoiceComics: true,
    invoke: invoke as Window["dlsitePlayer"]["invoke"], on: vi.fn(() => vi.fn()) };
  return { invoke, nas, asmr, nasWork, asmrWork, comic };
}

function openAsmrPlaylists() {
  const catalog = within(screen.getByRole("region", { name: "ASMR.ONE 作品库" }));
  const button = catalog.getByRole("button", { name: "在线列表" });
  expect(button.closest("header")).not.toBeNull();
  fireEvent.click(button);
  const nav = within(screen.getByLabelText("资料库导航"));
  expect(nav.queryByRole("button", { name: "在线列表" })).toBeNull();
  expect(nav.getByRole("button", { name: "在线库" })).toHaveAttribute("aria-current", "page");
  return within(screen.getByRole("region", { name: "ASMR.ONE 播放列表" }));
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: true });
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: false });
    this.dispatchEvent(new Event("play")); return Promise.resolve();
  });
});
afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); sessionStorage.clear(); });

describe("ASMR.ONE 详情中的自建版本", () => {
  function mount({ mobile = false, downloader = false, state = "found" } = {}) {
    const { nas, nasWork, asmrWork, invoke } = installBridge();
    const original = invoke.getMockImplementation()!;
    const inventory = vi.fn(async () => ({
      workId: asmrWork.rjCode, state: "exists", inLibrary: true as boolean | null, mediaStatus: "present", indexed: state === "found",
      kikoeru: state === "found" ? { state, work: nasWork } : { state },
    }));
    const bridge = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === channels.nasDownloadInventory) return inventory();
      if (channel === channels.nasDownloadConfig) return { serviceUrl: "http://download.fixture", hasToken: true };
      if (channel === channels.nasDownloadJobs) return [];
      if (channel === channels.favoriteList) return [{ id: "asmr.one:100001", remote: asmrWork }];
      return original(channel, payload);
    });
    Object.assign(window.dlsitePlayer, {
      isTauri: true, isMobile: mobile, platform: mobile ? "ios" : "darwin",
      supportsNasDownload: downloader, invoke: bridge,
    });
    render(<App />);
    return { nas, bridge, inventory };
  }

  it.each(["最近播放", "我喜欢的", "ASMR.ONE", "歌单"])("从%s打开后由用户自行切换，返回原列表且不触发播放", async origin => {
    const { nas, bridge } = mount();
    await screen.findByText("ASMR 作品");
    const nav = within(screen.getByLabelText("资料库导航"));
    const playlist = origin === "最近播放" || origin === "我喜欢的";
    if (playlist) openPlaylist(origin);
    else openOnlineLibrary("ASMR.ONE");
    if (origin === "歌单") {
      const lists = openAsmrPlaylists();
      fireEvent.click(await lists.findByRole("button", { name: /收藏列表/ }));
    }
    const open = playlist ? "打开作品 ASMR 作品" : "选择作品 ASMR 作品";
    fireEvent.click(await screen.findByRole("button", { name: open }));
    const button = await screen.findByRole("button", { name: "打开自建版本" });
    expect(bridge).toHaveBeenCalledWith(channels.nasDownloadInventory, {
      workId: "RJ01000001", kikoeruRootId: nas.id, includeDownloader: false,
    });
    expect(screen.getByRole("heading", { name: "ASMR 作品" })).toBeVisible();
    expect(bridge).not.toHaveBeenCalledWith(channels.kikoeruGetTracks, expect.objectContaining({ rootId: nas.id }));
    fireEvent.click(button);
    expect(await screen.findByRole("heading", { name: "NAS 作品" })).toBeVisible();
    await waitFor(() => expect(bridge).toHaveBeenCalledWith(channels.kikoeruGetTracks,
      expect.objectContaining({ rootId: nas.id })));
    expect(screen.queryByRole("button", { name: "打开自建版本" })).toBeNull();
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "返回作品库" }));
    expect(await screen.findByRole("button", { name: open })).toBeVisible();
    expect(nav.getByRole("button", { name: playlist ? "播放列表" : "在线库" })).toHaveAttribute("aria-current", "page");
    if (origin === "歌单") expect(screen.getByRole("button", { name: "全部播放列表" })).toBeVisible();
    else expect(screen.getByRole("region", { name: playlist ? origin : "ASMR.ONE 作品库" })).toBeVisible();
  });

  it("手机与下载按钮共用一次库存检查，继续在线只收起提示", async () => {
    const { inventory } = mount({ mobile: true, downloader: true });
    fireEvent.click(await screen.findByRole("button", { name: "打开作品 ASMR 作品" }));
    expect(await screen.findByRole("button", { name: "已入库" })).toBeDisabled();
    expect(await screen.findByText("Kikoeru 已收录")).toBeVisible();
    expect(inventory).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "继续在线" }));
    expect(screen.queryByText("Kikoeru 已收录")).toBeNull();
    expect(screen.getByRole("heading", { name: "ASMR 作品" })).toBeVisible();
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  });

  it("用户重新检查后提示与下载按钮同时反映新收录状态", async () => {
    const { inventory } = mount({ downloader: true });
    inventory.mockResolvedValueOnce({
      workId: "RJ01000001", state: "exists", inLibrary: true, mediaStatus: "present", indexed: false, kikoeru: { state: "missing" },
    });
    fireEvent.click(await screen.findByRole("button", { name: "打开作品 ASMR 作品" }));
    expect(await screen.findByRole("button", { name: "已有文件" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "重新检查" }));
    expect(await screen.findByRole("button", { name: "打开自建版本" })).toBeVisible();
    expect(await screen.findByRole("button", { name: "已入库" })).toBeDisabled();
    expect(inventory).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("同名空目录只显示一次提示，复查后可打开自建版本，移动端=%s", async mobile => {
    const { inventory } = mount({ mobile, downloader: true });
    inventory.mockResolvedValueOnce({
      workId: "RJ01000001", state: "unknown", inLibrary: null, mediaStatus: "placeholder", indexed: false, kikoeru: { state: "missing" },
    });
    fireEvent.click(await screen.findByRole("button", { name: "打开作品 ASMR 作品" }));
    expect(await screen.findByText(/同名路径/)).toBeVisible();
    expect(screen.queryByText(/已有文件/)).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "重新检查库存" }));
    expect(await screen.findByRole("button", { name: "打开自建版本" })).toBeVisible();
    expect(screen.queryByText(/同名路径/)).toBeNull();
    expect(inventory).toHaveBeenCalledTimes(2);
  });

  it("隐藏 Kikoeru 后不再查询来源，在线作品继续可用", async () => {
    localStorage.setItem("sidebar.showKikoeru", "false");
    const { inventory } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "打开作品 ASMR 作品" }));
    expect(await screen.findByRole("heading", { name: "ASMR 作品" })).toBeVisible();
    expect(inventory).not.toHaveBeenCalled();
  });

  it("播放在线音轨期间打开自建版本，不暂停、换曲或写入自建历史", async () => {
    const { bridge, nas } = mount();
    openOnlineLibrary("ASMR.ONE");
    fireEvent.click(await screen.findByRole("button", { name: "播放作品 ASMR 作品" }));
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce());
    const audio = document.querySelector("audio")!;
    const pauses = vi.mocked(HTMLMediaElement.prototype.pause).mock.calls.length;
    audio.currentTime = 23;
    fireEvent.click(screen.getByRole("button", { name: "选择作品 ASMR 作品" }));
    fireEvent.click(await screen.findByRole("button", { name: "打开自建版本" }));
    await screen.findByRole("heading", { name: "NAS 作品" });
    expect(document.querySelector("audio")).toBe(audio);
    expect(audio.currentTime).toBe(23);
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(pauses);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce();
    expect(bridge).not.toHaveBeenCalledWith(channels.playbackRememberWork, expect.objectContaining({ rootId: nas.id }));
  });

  it.each([["missing", /已有文件/], ["conflict", /编号匹配不唯一/], ["unavailable", /暂时无法连接 Kikoeru/]] as const)(
    "%s 不据此跳转，允许重试", async (state, message) => {
      const { inventory } = mount({ state });
      fireEvent.click(await screen.findByRole("button", { name: "打开作品 ASMR 作品" }));
      expect(await screen.findByText(message)).toBeVisible();
      expect(screen.queryByRole("button", { name: "打开自建版本" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "重新检查" }));
      await waitFor(() => expect(inventory).toHaveBeenCalledTimes(2));
    });
});

describe("从 ASMR.ONE 作品详情配置自建库下载", () => {
  async function open({ connected = true, existingTarget = false, indexedAfterSetup = false } = {}) {
    const { invoke: original, nas, asmr, nasWork, asmrWork } = installBridge();
    const source = { workId: asmrWork.rjCode, sourceUrl: asmr.path };
    const target = { mode: "native", kikoeruRootId: nas.id, rootFolderName: "新音声" };
    const configured = { ...target, serviceUrl: nas.path, hasToken: false, watcherEnabled: false,
      independentServiceUrl: "", independentHasToken: false };
    let saved = existingTarget;
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (!connected && channel === channels.libraryListRoots) return [asmr];
      if (channel === channels.nasDownloadConfig) return saved ? configured : { serviceUrl: "", hasToken: false };
      if (channel === channels.nasDownloadInventory) return saved && indexedAfterSetup
        ? { workId: source.workId, state: "exists", indexed: true, kikoeru: { state: "found", work: nasWork } }
        : { workId: source.workId, state: "missing", indexed: false, kikoeru: { state: "missing" } };
      if (channel === channels.nasDownloadNativeTargets) return {
        serverUrl: nas.path, libraries: ["收藏", target.rootFolderName], watcherEnabled: false,
      };
      if (channel === channels.nasDownloadConfigure) {
        saved = true;
        return configured;
      }
      if (channel === channels.nasDownloadJobs) return [];
      if (channel === channels.nasDownloadPreview) return {
        ...source, title: asmrWork.title, manifestId: "preview", totalFiles: 2,
        entries: ["01.mp3", "02.mp3"].map(path => ({ type: "file", path, size: 12 })),
      };
      if (channel === channels.nasDownloadEnqueue) return { ...source, id: "job", state: "queued" };
      return original(channel, payload);
    });
    Object.assign(window.dlsitePlayer, { isTauri: true, platform: "win32", supportsNasDownload: true, invoke });
    render(<App />);
    openOnlineLibrary("ASMR.ONE");
    fireEvent.click(await screen.findByRole("button", { name: "选择作品 ASMR 作品" }));
    await screen.findByRole("heading", { name: "ASMR 作品" });
    return { invoke, target, source };
  }

  async function chooseDirectory(name: string) {
    fireEvent.click(await screen.findByRole("button", { name: "保存到自建库" }));
    const directory = await screen.findByRole("combobox", { name: "作品根目录" });
    fireEvent.change(directory, { target: { value: name } });
  }

  it.each(["关闭", "未连接", "关闭且保留原生下载目录"])("Kikoeru %s时不显示保存入口，也不查库或读取目录", async state => {
    if (state !== "未连接") localStorage.setItem("sidebar.showKikoeru", "false");
    const { invoke } = await open({ connected: state !== "未连接", existingTarget: state === "关闭且保留原生下载目录" });
    expect(screen.queryByRole("button", { name: "保存到自建库" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadJobs);
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadInventory, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadNativeTargets, expect.anything());
  });

  it("仅点击后读取目录，取消后不写入设置或预览作品", async () => {
    const { invoke, target } = await open();
    await screen.findByRole("button", { name: "保存到自建库" });
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadNativeTargets, expect.anything());
    await chooseDirectory(target.rootFolderName);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadConfigure, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadPreview, expect.anything());
  });

  it("旧下载开关已关闭也可保存原生目录，直接选择当前作品的文件，确认后才入队", async () => {
    localStorage.setItem("nasDownload.enabled", "false");
    const { invoke, target, source } = await open();
    await chooseDirectory(target.rootFolderName);
    expect(invoke).toHaveBeenCalledWith(channels.nasDownloadNativeTargets, { kikoeruRootId: target.kikoeruRootId });
    fireEvent.click(screen.getByRole("button", { name: "继续选择文件" }));
    const dialog = await screen.findByRole("dialog", { name: "选择下载内容" });
    fireEvent.click(await within(dialog).findByRole("checkbox", { name: "选择 02.mp3" }));
    expect(dialog).toHaveTextContent(target.rootFolderName);
    expect(invoke).toHaveBeenCalledWith(channels.nasDownloadConfigure, target);
    expect(invoke).toHaveBeenCalledWith(channels.nasDownloadPreview, source);
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
    fireEvent.click(within(dialog).getByRole("button", { name: "保存所选内容" }));
    await screen.findByRole("button", { name: "排队中" });
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.nasDownloadEnqueue)).toEqual([[channels.nasDownloadEnqueue, {
      ...source, manifestId: "preview", selectedPaths: ["01.mp3"],
    }]]);
    expect(screen.getByRole("heading", { name: "ASMR 作品" })).toBeVisible();
  });

  it("保存目录后重新核对库存，配置期间已入库时不再预览或提交", async () => {
    const { invoke, target } = await open({ indexedAfterSetup: true });
    await chooseDirectory(target.rootFolderName);
    fireEvent.click(screen.getByRole("button", { name: "继续选择文件" }));
    expect(await screen.findByRole("button", { name: "已入库" })).toBeDisabled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadPreview, expect.anything());
    expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadEnqueue, expect.anything());
  });
});

describe("删除自建 Kikoeru 作品", () => {
  function setupDelete() {
    const { nas, nasWork, asmrWork, invoke: original } = installBridge();
    const workId = "RJ100001";
    nasWork.rjCode = asmrWork.rjCode = workId;
    let deleted = false;
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === channels.kikoeruPrepareDelete) return {
        workId, title: nasWork.title, serverUrl: nas.path, rootFolderName: "作品", folder: workId,
        confirmationId: "challenge", canDeleteFiles: true,
      };
      if (channel === channels.kikoeruDeleteWork) {
        deleted = true;
        return { workId, filesDeleted: false, warning: null };
      }
      if (channel === channels.kikoeruListWorks && deleted && (payload as { rootId: number }).rootId === nas.id) {
        return { items: [], currentPage: 1, pageSize: 50, totalCount: 0, totalPages: 0 };
      }
      if (channel === channels.nasDownloadInventory) return deleted
        ? { workId, indexed: false, state: "missing", kikoeru: { state: "missing" } }
        : { workId, indexed: true, state: "exists", kikoeru: { state: "found", work: nasWork } };
      return original(channel, payload);
    });
    Object.assign(window.dlsitePlayer, { isTauri: true, supportsKikoeruDelete: true, invoke });
    render(<App />);
    return invoke;
  }

  async function remove() {
    fireEvent.click(await screen.findByRole("button", { name: "从 Kikoeru 删除作品" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认移除" }));
    expect(await screen.findByText(/已从 Kikoeru 移除 RJ100001/)).toBeVisible();
  }

  it("删除后关闭详情并刷新当前库，不再显示已删除作品，停止其播放", async () => {
    const invoke = setupDelete();
    openOnlineLibrary("Kikoeru");
    fireEvent.click(await screen.findByRole("button", { name: "播放作品 NAS 作品" }));
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce());
    const audio = document.querySelector("audio")!;
    expect(audio.paused).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "选择作品 NAS 作品" }));
    await remove();
    expect(invoke).toHaveBeenCalledWith(channels.kikoeruDeleteWork, {
      rootId: 31, workId: "100001", confirmationId: "challenge", deleteFiles: false,
    });
    await waitFor(() => expect(invoke.mock.calls.filter(([op, p]) =>
      op === channels.kikoeruListWorks && (p as { rootId: number }).rootId === 31)).toHaveLength(2));
    expect(screen.queryByRole("heading", { name: "NAS 作品" })).toBeNull();
    expect(screen.queryByRole("button", { name: "选择作品 NAS 作品" })).toBeNull();
    expect(audio.paused).toBe(true);
    expect(audio).not.toHaveAttribute("src");
  });

  it("删除后重新查库存，不打断同一编号的 ASMR.ONE 音轨", async () => {
    const invoke = setupDelete();
    openOnlineLibrary("ASMR.ONE");
    fireEvent.click(await screen.findByRole("button", { name: "播放作品 ASMR 作品" }));
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce());
    const audio = document.querySelector("audio")!;
    fireEvent.click(screen.getByRole("button", { name: "选择作品 ASMR 作品" }));
    const open = await screen.findByRole("button", { name: "打开自建版本" });
    expect(screen.queryByRole("button", { name: "从 Kikoeru 删除作品" })).toBeNull();
    fireEvent.click(open);
    await remove();
    fireEvent.click(await screen.findByRole("button", { name: "选择作品 ASMR 作品" }));
    await waitFor(() => expect(invoke.mock.calls.filter(([op]) => op === channels.nasDownloadInventory)).toHaveLength(2));
    expect(screen.queryByRole("button", { name: "打开自建版本" })).toBeNull();
    expect(document.querySelector("audio")).toBe(audio);
    expect(audio.paused).toBe(false);
    expect(invoke).not.toHaveBeenCalledWith(channels.favoriteSet, expect.anything());
  });
});

describe("在线作品库排序", () => {
  it.each(["darwin", "ios", "android"])("%s 重启后首屏沿用各作品库最后选择的排序", async platform => {
    const { invoke, nas, asmr } = installBridge();
    Object.assign(window.dlsitePlayer, { isTauri: true, isMobile: platform !== "darwin", platform });
    const app = render(<App />);
    const open = async (name: "Kikoeru" | "ASMR.ONE") => {
      openOnlineLibrary(name);
      const catalog = within(await screen.findByRole("region", { name: `${name} 作品库` }));
      return catalog.findByRole("combobox", { name: "排序" });
    };
    const firstPage = (rootId: number) => invoke.mock.calls.find(([channel, request]) =>
      channel === channels.kikoeruListWorks && (request as { rootId: number }).rootId === rootId)?.[1];

    await screen.findByText("NAS 作品");
    const kikoeru = await open("Kikoeru");
    expect(kikoeru).toHaveValue("release");
    fireEvent.change(kikoeru, { target: { value: "rating" } });
    const online = await open("ASMR.ONE");
    expect(online).toHaveValue("updated");
    fireEvent.change(online, { target: { value: "release" } });
    expect(await open("Kikoeru")).toHaveValue("rating");

    invoke.mockClear();
    app.rerender(<App key="restart" />);
    await screen.findByText("NAS 作品");
    expect(await open("ASMR.ONE")).toHaveValue("release");
    const restored = await open("Kikoeru");
    expect(restored).toHaveValue("rating");
    await waitFor(() => {
      expect(firstPage(nas.id)).toMatchObject({ page: 1, sort: "rating" });
      expect(firstPage(asmr.id)).toMatchObject({ page: 1, sort: "release" });
    });
    fireEvent.change(restored, { target: { value: "release" } });
    app.rerender(<App key="back-to-default" />);
    await screen.findByText("NAS 作品");
    expect(await open("Kikoeru")).toHaveValue("release");
  });
});

describe("移动端资料库导航", () => {
  function installMobileBridge() {
    const { invoke } = installBridge();
    Object.assign(window.dlsitePlayer, {
      platform: "ios", isMobile: true, isTauri: true,
      nativeAudio: { command: async () => null, onState: () => () => {} },
    });
    return invoke;
  }

  const tabs = () => within(screen.getByRole("navigation", { name: "资料库导航" }));
  const localTab = () => tabs().getByRole("button", { name: "本地" });
  const openSettings = () => fireEvent.click(tabs().getByRole("button", { name: "设置" }));

  it("隐藏 Kikoeru 后在线库忽略上次来源，直接打开 ASMR.ONE 且不显示切换按钮", async () => {
    installMobileBridge();
    localStorage.setItem("mobile.lastOnlineLibrary", "kikoeru");
    localStorage.setItem("sidebar.showKikoeru", "false");
    render(<App />);
    const online = tabs().getByRole("button", { name: "在线库" });
    fireEvent.click(online);
    expect(await screen.findByRole("button", { name: "选择作品 ASMR 作品" })).toBeVisible();
    expect(online).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("group", { name: "在线库来源" })).toBeNull();
  });

  it("没有缓存服务时直接打开本机文件，进入本机时才读取完整索引", async () => {
    const invoke = installMobileBridge();
    render(<App />);
    await screen.findByText("NAS 作品", {}, { timeout: 3000 });
    const history = () => invoke.mock.calls.filter(([channel]) => channel === channels.libraryListWorks);
    expect(history()).toEqual([[channels.libraryListWorks, { recentOnly: true }]]);
    fireEvent.click(localTab());
    await waitFor(() => expect(history()).toHaveLength(2));
    expect(history()[1][1]).toBeUndefined();
  });

  it.each(["true", "false"])("冷启动时按未播放作品数量打开本机，忽略旧开关 %s", async old => {
    localStorage.setItem("mobile.showLocalLibrary", old);
    const invoke = installMobileBridge();
    let resolve!: (roots: LibraryRootSummary[]) => void;
    const pending = new Promise<LibraryRootSummary[]>(done => { resolve = done; });
    const original = invoke.getMockImplementation()!;
    const local = { ...work("local:root-7:folder:.", "夏夜", "audio", "file:///夏夜"), sourceType: "local",
      metadataJson: {}, lastPlayedAt: null };
    const list = vi.fn(async () => ({ albums: [], availableBytes: 1e9 }));
    Object.assign(window.dlsitePlayer, {
      offline: { list, progress: async () => null },
      invoke: async (channel: string, payload?: unknown) => {
        if (channel === channels.libraryListRoots) return pending;
        if (channel === channels.libraryListWorks && !payload) return [local];
        return original(channel, payload);
      },
    });
    render(<App />);
    await screen.findByText("NAS 作品");
    fireEvent.click(localTab());
    await act(async () => resolve([{ ...root(7, "/imports/7/夏夜"), type: "local", imported: true, workDirectoryDepth: 0 }]));
    expect(await screen.findByRole("button", { name: "打开作品 夏夜" })).toBeVisible();
    const group = () => within(screen.getByRole("group", { name: "本地内容" }));
    expect(group().getAllByRole("button").map(b => b.textContent)).toEqual(["本机文件", "已缓存"]);
    fireEvent.click(group().getByRole("button", { name: "已缓存" }));
    expect(await screen.findByRole("region", { name: "本地缓存" })).toBeVisible();
    fireEvent.click(tabs().getByRole("button", { name: "播放列表" }));
    fireEvent.click(localTab());
    expect(group().getByRole("button", { name: "本机文件" })).toHaveAttribute("aria-pressed", "true");
    await act(async () => { openSettings(); });
    expect(screen.queryByRole("switch", { name: /单独显示.*本机/ })).toBeNull();
  });

  it("手机播放列表默认显示最近播放，收藏直达，自建列表逐层返回并保留目录位置", async () => {
    const invoke = installMobileBridge();
    Object.assign(window.dlsitePlayer, {
      invoke: async (channel: string, payload?: unknown) => channel === channels.collectionList
        ? [{ id: 9, name: "夜间歌单", workIds: [] }] : invoke(channel, payload),
    });
    render(<App />);
    await screen.findByText("NAS 作品");
    const group = () => within(screen.getByRole("group", { name: "播放列表分类" }));
    const tab = (name: string) => group().getByRole("button", { name });
    const home = tabs().getByRole("button", { name: "播放列表" });
    expect(group().getAllByRole("button").map(b => b.textContent)).toEqual(["最近播放", "我喜欢的", "自建列表"]);
    expect(tab("最近播放")).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("button", { name: "Kuma 播放列表" })).toBeNull();
    fireEvent.click(tab("我喜欢的"));
    expect(tab("我喜欢的")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("region", { name: "我喜欢的" })).toBeVisible();
    expect(home).toHaveAttribute("aria-current", "page");
    fireEvent.click(tab("自建列表"));
    expect(tab("自建列表")).toHaveAttribute("aria-pressed", "true");
    const directory = screen.getByRole("region", { name: "自建列表" });
    const body = directory.querySelector(".local-library-body")!;
    body.scrollTop = 240;
    fireEvent.click(within(directory).getByRole("button", { name: /^夜间歌单/ }));
    expect(await screen.findByRole("heading", { name: "夜间歌单" })).toBeVisible();
    expect(home).toHaveAttribute("aria-current", "page");
    fireEvent.click(screen.getByRole("button", { name: "返回自建列表" }));
    expect(await screen.findByRole("region", { name: "自建列表" })).toBe(directory);
    expect(body.scrollTop).toBe(240);
    await act(async () => { fireEvent.click(home); });
    expect(tab("最近播放")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("region", { name: "最近播放" })).toBeVisible();
  });

  it("从服务设置重按设置标签直接返回概览", async () => {
    installMobileBridge();
    render(<App />);
    await screen.findByText("NAS 作品");
    openSettings();
    const services = within(screen.getByRole("navigation", { name: "服务和存储" }));
    fireEvent.click(services.getByRole("button", { name: "Kikoeru" }));
    expect(screen.getByRole("switch", { name: "显示 Kikoeru 入口" })).toBeVisible();
    expect(tabs().getByRole("button", { current: "page" })).toHaveTextContent("设置");
    openSettings();
    expect(screen.getByRole("navigation", { name: "服务和存储" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "返回设置" })).toBeNull();
  });

  it("从服务详情页头退回设置概览，保留当前标签", async () => {
    installMobileBridge();
    render(<App />);
    await screen.findByText("NAS 作品");
    fireEvent.click(tabs().getByRole("button", { name: "设置" }));
    const services = within(screen.getByRole("navigation", { name: "服务和存储" }));
    fireEvent.click(services.getByRole("button", { name: "Kikoeru" }));
    fireEvent.click(screen.getByRole("button", { name: "返回设置" }));
    expect(await screen.findByRole("navigation", { name: "服务和存储" })).toBeVisible();
    expect(tabs().getByRole("button", { current: "page" })).toHaveTextContent("设置");
    expect(screen.queryByRole("button", { name: "返回设置" })).toBeNull();
  });

  it("作品和歌单页头可逐层返回 ASMR.ONE 作品库，底栏只保留导航标签", async () => {
    installMobileBridge();
    render(<App />);
    await screen.findByText("ASMR 作品");
    openOnlineLibrary("ASMR.ONE");
    await screen.findByRole("button", { name: "选择作品 ASMR 作品" });
    const entries = () => tabs().getAllByRole("button").map(button => button.textContent);
    const catalogTabs = entries();
    const lists = openAsmrPlaylists();
    fireEvent.click(await lists.findByRole("button", { name: /收藏列表/ }));
    fireEvent.click(await screen.findByRole("button", { name: "选择作品 ASMR 作品" }));
    expect(await screen.findByRole("region", { name: "作品详情" })).toBeVisible();
    expect(tabs().queryByRole("button", { name: /返回/ })).toBeNull();
    expect(entries()).toEqual(catalogTabs);
    fireEvent.click(screen.getByRole("button", { name: "返回作品库" }));
    fireEvent.click(await screen.findByRole("button", { name: "全部播放列表" }));
    expect(await screen.findByRole("button", { name: /收藏列表/ })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "返回 ASMR.ONE" }));
    expect(await screen.findByRole("region", { name: "ASMR.ONE 作品库" })).toBeVisible();
  });

  it("Android 队列跟随原生缓冲、网络失败、重试和暂停状态", async () => {
    const { nasWork } = installBridge();
    nasWork.mediaFiles[0].durationMs = 1_473_000;
    const command = vi.fn<NativeAudio["command"]>(async () => null);
    let publish!: (state: NativeAudioState) => void;
    const nativeAudio: NativeAudio = { command, onState(fn) { publish = fn; return () => {}; } };
    Object.assign(window.dlsitePlayer, { platform: "android", isMobile: true, isTauri: true, nativeAudio });
    render(<App />);
    openOnlineLibrary("Kikoeru");
    fireEvent.click(await screen.findByRole("button", { name: "播放作品 NAS 作品" }));
    fireEvent.click(await screen.findByRole("button", { name: "打开正在播放详情" }));
    expect(await screen.findByRole("button", { name: "播放队列" })).toHaveAttribute("aria-expanded", "true");
    const current = await screen.findByRole("button", { name: /^播放队列第 1 项/ });
    const load = command.mock.calls.find(([action]) => action.op === "set")![0];
    if (load.op !== "set") throw new Error("未启动系统播放器");
    const state = { revision: load.revision, serial: 1, id: 1, index: 0, queueLength: 1, volume: 1,
      positionMs: 0, durationMs: null, canNext: false, canPrevious: false, autoplay: true };
    await act(async () => publish({ ...state, sequence: 1, phase: "waiting" }));
    expect(current).toHaveTextContent("正在缓冲");
    expect(current).toHaveTextContent("24:33");
    await act(async () => publish({ ...state, sequence: 2, phase: "error", code: "network", autoplay: false }));
    expect(current).toHaveTextContent("连接失败，点播放重试");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "播放" })); });
    expect(command).toHaveBeenCalledWith({ op: "toggle", revision: load.revision });
    const measured = { ...state, durationMs: 1_472_998 };
    await act(async () => publish({ ...measured, sequence: 3, phase: "playing" }));
    expect(current).toHaveTextContent("正在播放");
    await act(async () => publish({ ...measured, sequence: 4, phase: "paused", autoplay: false }));
    expect(current).toHaveTextContent("已暂停");
    expect(current).toHaveTextContent("24:32");
    expect(screen.getByRole("slider", { name: "播放进度" })).toHaveAttribute("max", "1472.998");
    fireEvent.click(screen.getByRole("button", { name: "定位当前音轨" }));
    expect(await screen.findByRole("button", { name: "播放音轨 NAS 作品.mp3" })).toHaveTextContent("24:32");
    expect(nasWork.mediaFiles[0].durationMs).toBe(1_473_000);
  });

  it.each(["ios", "android"])("%s 只有收到明确交接才由网页通过网关续播，下一首沿用原队列回到系统播放器", async platform => {
    const { invoke, nasWork } = installBridge();
    const first = nasWork.mediaFiles[0];
    const next = { ...first, id: "second", path: first.path + "2", url: first.url + "2", relativePath: "附录/第二首.wav" };
    const video = { ...first, id: "third", path: first.path + "3", url: first.url + "3", relativePath: "视频.mp4", type: "video" as const };
    nasWork.mediaFiles.unshift(next);
    nasWork.mediaFiles.push(video);
    nasWork.audioCount = 2;
    nasWork.videoCount = 1;
    const command = vi.fn<NativeAudio["command"]>(async () => null);
    const loads = () => command.mock.calls.map(([action]) => action).filter(action => action.op === "set");
    let publish!: (state: NativeAudioState) => void;
    const nativeAudio: NativeAudio = { command, onState(fn) { publish = fn; return () => {}; } };
    Object.assign(window.dlsitePlayer, { platform, isMobile: true, isTauri: true, supportsMediaCache: true, nativeAudio });
    const { container, unmount } = render(<App />);
    openOnlineLibrary("Kikoeru");
    fireEvent.click(await screen.findByRole("button", { name: "播放作品 NAS 作品" }));
    await waitFor(() => expect(loads()).toHaveLength(1));
    const initial = loads()[0];
    expect(initial).toMatchObject({ index: 0, tracks: [{ url: first.url }, { url: next.url }, { url: video.url }] });
    const state = { revision: initial.revision, serial: 1, id: 1, index: 0, queueLength: 3, volume: .32,
      positionMs: 12345, durationMs: 60000, canNext: true, canPrevious: false, autoplay: true };
    let sequence = 0;
    for (const code of ["permission", "network", "other"] as const) {
      act(() => publish({ ...state, sequence: ++sequence, phase: "error", code, autoplay: false }));
      expect(container.querySelector("audio")).toBeNull();
      if (code === "network") {
        expect(screen.getByText("连接失败，点播放重试")).toBeVisible();
        expect(container.querySelector(".app-notice-error")).toBeNull();
        expect(screen.getByRole("button", { name: "播放" })).toBeEnabled();
      }
    }
    expect(invoke.mock.calls.some(([channel]) => channel === channels.mediaCacheResolve)).toBe(false);
    act(() => publish({ ...state, sequence: ++sequence, phase: "web", code: "decode" }));
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce());
    expect(command).toHaveBeenCalledWith({ op: "stop", revision: initial.revision });
    expect(invoke).toHaveBeenCalledWith(channels.mediaCacheResolve, expect.objectContaining({ workId: nasWork.id, url: first.url }));
    const audio = container.querySelector("audio")!;
    expect(audio.src).toBe("http://127.0.0.1:45000/kuma/test/file.mp3");
    expect(audio.volume).toBe(.32);
    Object.defineProperty(audio, "duration", { configurable: true, value: 60 });
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(12.345);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "下一项" })); });
    expect(loads()[1]).toMatchObject({ tracks: initial.tracks, index: 1, volume: .32, autoplay: true });
    expect(container.querySelector("audio")).toBeNull();
    expect(audio.hasAttribute("src")).toBe(false);
    const selected = { ...state, revision: loads()[1].revision, index: 2, canNext: false, canPrevious: true };
    await act(async () => publish({ ...selected, sequence: ++sequence, phase: "error", code: "permission", autoplay: false }));
    expect(container.querySelector("video[src]")).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith(channels.mediaCacheResolve, expect.objectContaining({ url: video.url }));
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce();
    expect(command).not.toHaveBeenCalledWith({ op: "stop", revision: selected.revision });
    expect(screen.getByText(/已无法访问/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    expect(command).toHaveBeenCalledWith({ op: "toggle", revision: selected.revision });
    await act(async () => publish({ ...selected, sequence: ++sequence, phase: "web" }));
    expect(container.querySelector("video")?.src).toContain("file.mp4");
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(2);
    unmount();
  });
});

describe("desktop multi-library integration", () => {
  it("电脑端本地音声在目录返回后优先打开本机文件，离开已缓存再进入仍显示本机文件", async () => {
    const { invoke } = installBridge();
    const imported = { ...work("local:root-7:folder:.", "夏夜", "audio", "file:///夏夜"), sourceType: "local",
      metadataJson: {}, lastPlayedAt: null };
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    Object.assign(window.dlsitePlayer, {
      isTauri: true, platform: "darwin",
      offline: { list: async () => ({ albums: [], availableBytes: 1e9 }), progress: async () => null },
      invoke: async (channel: string, payload?: unknown) => {
        if (channel === channels.libraryListRoots) {
          await pending;
          return [{ ...root(7, "/imports/7/夏夜"), type: "local", imported: true, workDirectoryDepth: 0 }];
        }
        if (channel === channels.libraryListWorks) return [imported];
        return invoke(channel, payload);
      },
    });
    render(<App />);
    const nav = within(screen.getByLabelText("资料库导航"));
    const local = nav.getByRole("button", { name: "本地音声" });
    fireEvent.click(local);
    await act(async () => finish());
    expect(await screen.findByRole("button", { name: "打开作品 夏夜" })).toBeVisible();
    expect(local).toHaveAttribute("aria-current", "page");
    const group = () => within(screen.getByRole("group", { name: "本地内容" }));
    expect(group().getByRole("button", { name: "本机文件", pressed: true })).toBeVisible();
    fireEvent.click(group().getByRole("button", { name: "已缓存" }));
    expect(await screen.findByRole("region", { name: "本地缓存" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "打开作品 夏夜" })).toBeNull();
    fireEvent.click(nav.getByRole("button", { name: "播放列表" }));
    fireEvent.click(local);
    expect(group().getByRole("button", { name: "本机文件", pressed: true })).toBeVisible();
    expect(await screen.findByRole("button", { name: "打开作品 夏夜" })).toBeVisible();
  });

  it("从桌面在线库默认进入 ASMR.ONE，通过页头切到 Kikoeru 后重启仍打开该库", async () => {
    installBridge();
    const app = render(<App />);
    const nav = () => within(screen.getByLabelText("资料库导航"));
    const sources = () => within(screen.getByRole("group", { name: "在线库来源" }));
    expect(nav().queryByRole("button", { name: "ASMR.ONE" })).toBeNull();
    expect(nav().queryByRole("button", { name: "Kikoeru" })).toBeNull();
    fireEvent.click(nav().getByRole("button", { name: "在线库" }));
    expect(await screen.findByRole("button", { name: "选择作品 ASMR 作品" })).toBeVisible();
    expect(sources().getByRole("button", { name: "ASMR.ONE", pressed: true })).toBeVisible();
    const kikoeru = sources().getByRole("button", { name: "Kikoeru", pressed: false });
    expect(kikoeru.closest("header")).not.toBeNull();
    fireEvent.click(kikoeru);
    expect(await screen.findByRole("button", { name: "选择作品 NAS 作品" })).toBeVisible();
    expect(nav().getByRole("button", { name: "在线库", current: "page" })).toBeVisible();

    app.rerender(<App key="restart" />);
    fireEvent.click(nav().getByRole("button", { name: "在线库" }));
    expect(await screen.findByRole("button", { name: "选择作品 NAS 作品" })).toBeVisible();
    expect(sources().getByRole("button", { name: "Kikoeru", pressed: true })).toBeVisible();
  });

  it("ASMR.ONE 收藏跨节点复用，卡片摘要不保存音轨，个人播放列表同步显示爱心", async () => {
    const { invoke, asmrWork } = installBridge();
    render(<App />);
    openOnlineLibrary("ASMR.ONE");
    fireEvent.click(await screen.findByRole("button", { name: "加入我喜欢的 ASMR 作品" }));
    await screen.findByRole("button", { name: "取消喜欢 ASMR 作品" });
    expect(invoke).toHaveBeenCalledWith(channels.favoriteSet, expect.objectContaining({
      liked: true, id: "asmr.one:100001", remote: expect.objectContaining({ mediaFiles: [], subtitleFiles: [], progress: 0 }),
    }));
    expect(invoke.mock.calls.some(([channel]) => channel === channels.playbackRememberWork)).toBe(false);
    const playlists = openAsmrPlaylists();
    fireEvent.click(await playlists.findByRole("button", { name: /收藏列表/ }));
    expect(await screen.findByRole("button", { name: "取消喜欢 ASMR 作品" })).toHaveAttribute("aria-pressed", "true");
    const current = root(88, "https://api.asmr-300.com");
    const [rebound] = resolveFavorites([{ id: "asmr.one:100001", remote: asmrWork }], [], current);
    expect(rebound).toMatchObject({ id: "kikoeru:root-88:100001", rootPaths: [current.path] });
    expect(rebound.coverPath).toContain(current.path);
  });

  it("keeps the comic entry while restoring both saved remote roots without default cloud connections", async () => {
    const { invoke, nas, asmr } = installBridge();
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "音声漫画" }));
    await screen.findByRole("button", { name: "查看作品 漫画作品" });
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks, expect.objectContaining({ rootId: nas.id }));
      expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks, expect.objectContaining({ rootId: asmr.id }));
    });
    expect(within(screen.getByLabelText("资料库导航")).getByRole("button", { name: "音声漫画" })).toHaveClass("active");
    expect(invoke.mock.calls.some(([channel]) => channel === channels.kikoeruConnect)).toBe(false);
  });

  it("restores subtitle browsing, ASMR browsing and personal playlists", async () => {
    const { invoke, nas, asmr } = installBridge();
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "音声漫画" }));
    await screen.findByRole("button", { name: "查看作品 漫画作品" });
    const nav = within(screen.getByLabelText("资料库导航"));
    openOnlineLibrary("Kikoeru");
    await screen.findByRole("button", { name: "选择作品 NAS 作品" });
    const catalog = within(screen.getByRole("region", { name: "Kikoeru 作品库" }));
    expect(catalog.queryByRole("button", { name: "在线列表" })).toBeNull();
    expect(catalog.getByRole("button", { name: "服务器设置" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "仅看字幕", pressed: false }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks, expect.objectContaining({ rootId: nas.id, subtitle: "with" })));
    openOnlineLibrary("ASMR.ONE");
    await screen.findByRole("button", { name: "选择作品 ASMR 作品" });
    expect(screen.getByRole("button", { name: "仅看字幕", pressed: false })).toBeVisible();
    openOnlineLibrary("Kikoeru");
    expect(await screen.findByRole("button", { name: "仅看字幕", pressed: true })).toBeVisible();
    openOnlineLibrary("ASMR.ONE");
    const playlists = openAsmrPlaylists();
    fireEvent.click(await playlists.findByRole("button", { name: /收藏列表/ }));
    await screen.findByRole("button", { name: "选择作品 ASMR 作品" });
    expect(invoke).toHaveBeenCalledWith(channels.asmrPlaylistsGet, { rootId: asmr.id, username: "listener" });
    expect(invoke).toHaveBeenCalledWith(channels.asmrPlaylistsWorks, expect.objectContaining({ rootId: asmr.id, playlistId: "list-1" }));
    fireEvent.click(screen.getByRole("button", { name: "全部播放列表" }));
    fireEvent.click(screen.getByRole("button", { name: "返回 ASMR.ONE" }));
    expect(screen.getByRole("region", { name: "ASMR.ONE 作品库" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "ASMR.ONE 播放列表" })).toBeNull();
    expect(nav.getByRole("button", { name: "在线库" })).toHaveClass("active");
  });

  it("honors saved ASMR auto selection without replacing the selected comic library", async () => {
    const { invoke, asmr } = installBridge({ autoSelect: true });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "音声漫画" }));
    await screen.findByRole("button", { name: "查看作品 漫画作品" });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruConnect, { rootId: asmr.id, serverUrl: asmr.path }));
    expect(within(screen.getByLabelText("资料库导航")).getByRole("button", { name: "音声漫画" })).toHaveClass("active");
  });

  it("preserves source ownership while playing remote audio, switching to comics, and merging recent history", async () => {
    const { invoke, nas, nasWork, comic } = installBridge();
    const { container } = render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "音声漫画" }));
    await screen.findByRole("button", { name: "查看作品 漫画作品" });
    const nav = within(screen.getByLabelText("资料库导航"));
    openOnlineLibrary("Kikoeru");
    await screen.findByRole("button", { name: "选择作品 NAS 作品" });
    fireEvent.click(screen.getByRole("button", { name: "播放作品 NAS 作品" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.playbackRememberWork, {
      rootId: nas.id, work: expect.objectContaining({ id: nasWork.id }),
    }));
    const audio = container.querySelector("audio")!;
    const pauseCount = vi.mocked(HTMLMediaElement.prototype.pause).mock.calls.length;
    openOnlineLibrary("ASMR.ONE");
    await screen.findByRole("button", { name: "选择作品 ASMR 作品" });
    expect(container.querySelector("audio")).toBe(audio);
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(pauseCount);
    fireEvent.click(nav.getByRole("button", { name: "音声漫画" }));
    fireEvent.click(await screen.findByRole("button", { name: "查看作品 漫画作品" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "播放所选版本" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.voiceComicRememberWork, { workId: comic.id, mediaId: comic.mediaFiles[0].id }));
    expect(invoke.mock.calls.filter(([channel, payload]) => channel === channels.playbackRememberWork
      && (payload as { work?: LibraryWorkSummary })?.work?.id === comic.id)).toEqual([]);
    fireEvent.click(nav.getByRole("button", { name: "播放列表" }));
    const recent = within(await screen.findByRole("region", { name: "最近播放" }));
    await recent.findByRole("button", { name: "打开作品 NAS 作品" });
    expect(recent.getByRole("button", { name: "打开作品 ASMR 作品" })).toBeVisible();
    expect(recent.getByRole("button", { name: "打开作品 漫画作品" })).toBeVisible();
    expect(invoke).toHaveBeenCalledWith(channels.voiceComicRecentWorks);
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.libraryListWorks).length).toBeGreaterThan(1);
  });

  it("does not auto connect an empty profile and allows deliberate server setup", async () => {
    const { invoke, nas } = installBridge({ savedRoots: false });
    localStorage.setItem("library.remoteSort.kikoeru", "updated");
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "音声漫画" }));
    await screen.findByRole("button", { name: "查看作品 漫画作品" });
    await act(async () => {});
    expect(invoke.mock.calls.some(([channel]) => channel === channels.kikoeruConnect)).toBe(false);
    openOnlineLibrary("Kikoeru");
    fireEvent.click(await screen.findByRole("button", { name: "服务器设置" }));
    fireEvent.change(await screen.findByLabelText("服务器地址"), { target: { value: nas.path } });
    fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    await screen.findByRole("button", { name: "选择作品 NAS 作品" });
    expect(screen.getByRole("combobox", { name: "排序" })).toHaveValue("updated");
    expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks, expect.objectContaining({ rootId: nas.id, sort: "updated" }));
    expect(invoke).toHaveBeenCalledWith(channels.kikoeruConnect, { serverUrl: nas.path });
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.kikoeruConnect)).toHaveLength(1);
  });

  it("lets a disconnected user visit the playlist gate and return without connecting", async () => {
    const { invoke } = installBridge({ savedRoots: false, loggedIn: false });
    render(<App />);
    await screen.findByRole("button", { name: "音声漫画" });
    openOnlineLibrary("ASMR.ONE");
    const playlists = openAsmrPlaylists();
    expect(playlists.getByRole("button", { name: "连接 ASMR.ONE" })).toBeVisible();
    fireEvent.click(playlists.getByRole("button", { name: "返回 ASMR.ONE" }));
    expect(screen.getByRole("region", { name: "ASMR.ONE 作品库" })).toBeVisible();
    expect(invoke.mock.calls.some(([channel]) => channel === channels.kikoeruConnect || channel === channels.asmrPlaylistsGet)).toBe(false);
  });

  it("allows ASMR login from the playlist gate", async () => {
    const { invoke, asmr } = installBridge({ loggedIn: false });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "音声漫画" }));
    await screen.findByRole("button", { name: "查看作品 漫画作品" });
    const nav = within(screen.getByLabelText("资料库导航"));
    openOnlineLibrary("ASMR.ONE");
    const playlists = openAsmrPlaylists();
    expect(playlists.getByRole("button", { name: "返回 ASMR.ONE" })).toBeVisible();
    fireEvent.click(playlists.getByRole("button", { name: "登录 ASMR.ONE" }));
    fireEvent.change(await screen.findByLabelText("ASMR.ONE 用户名"), { target: { value: "listener" } });
    fireEvent.change(screen.getByLabelText("ASMR.ONE 密码"), { target: { value: "fictional-test-password" } });
    fireEvent.click(screen.getByRole("button", { name: "登录并连接 ASMR.ONE" }));
    await screen.findByRole("button", { name: /收藏列表/ });
    expect(nav.getByRole("button", { name: "在线库" })).toHaveAttribute("aria-current", "page");
    expect(invoke).toHaveBeenCalledWith(channels.kikoeruConnect, { rootId: asmr.id, serverUrl: asmr.path,
      username: "listener", password: "fictional-test-password" });
  });
});

function renderOfflineApp(mobile: boolean, withSavedAlbums = false, waitForIndex?: () => Promise<void>) {
  const { invoke, nasWork } = installBridge();
  const id = "local:offline:album";
  const sourceFile = nasWork.mediaFiles[0];
  nasWork.mediaFiles.push({ ...sourceFile, id: "second", relativePath: "另一音轨.wav",
    path: sourceFile.path + "-2", url: sourceFile.url + "-2" });
  nasWork.audioCount = 2;
  const file = { relativePath: sourceFile.relativePath, type: "audio", sizeBytes: 9000 };
  const work: LibraryWorkSummary = { ...nasWork, id, title: "离线副本", sourceType: "local", rootPaths: ["/offline"],
    filesDeferred: true, audioCount: 1, lastPlayedAt: null, metadataJson: {}, mediaFiles: [] };
  const second = { ...work, id: "local:offline:rain", title: "雨夜", rjCode: "RJ01000002", externalId: null };
  const albums = withSavedAlbums ? [
    { work, files: [file] },
    { work: second, files: [{ ...file, relativePath: "雨夜.mp3" }] },
  ] : [];
  const original = invoke.getMockImplementation()!;
  const download = vi.fn(async () => {
    albums.push({ work, files: [file] });
    return { id, added: 1, cancelled: false };
  });
  const remove = vi.fn(async (workId: string, paths: string[]) => {
    const index = albums.findIndex(album => album.work.id === workId);
    if (index >= 0 && paths.includes(file.relativePath)) albums.splice(index, 1);
  });
  const store = {
    list: vi.fn(async (key?: string) => ({
      albums: key ? albums.filter(a => a.work.id === (key === nasWork.id ? id : key)) : [...albums],
      availableBytes: 2 ** 30,
    })),
    download, remove, progress: vi.fn(async () => null), cancel: vi.fn(),
  };
  const bridge = vi.fn(async (channel: string, payload?: unknown) => {
    if (channel === channels.libraryListWorks && waitForIndex) {
      const snapshot = albums.map(album => ({ ...album.work, lastPlayedAt: nasWork.lastPlayedAt }));
      await waitForIndex();
      return snapshot;
    }
    if (channel === channels.librarySearchMedia) return [];
    if (channel === channels.libraryWorkFiles && payload === id) return {
      mediaFiles: [{ ...file, path: "/offline/file.mp3", url: "http://127.0.0.1:4554/offline.mp3" }], subtitleFiles: [],
    };
    return original(channel, payload);
  });
  Object.assign(window.dlsitePlayer, { isTauri: true, isMobile: mobile, platform: mobile ? "ios" : "darwin",
    offline: store, invoke: bridge });
  render(<App />);
  return { bridge, store, id, file, nasWork, sourceFile };
}

async function openOfflinePage(mobile: boolean) {
  const nav = within(screen.getByLabelText("资料库导航"));
  if (mobile) expect(nav.queryByRole("button", { name: "本机" })).toBeNull();
  const name = mobile ? "本地" : "本地音声";
  const entry = nav.getByRole("button", { name });
  expect(entry).not.toHaveAttribute("aria-haspopup", "dialog");
  expect(entry).toHaveTextContent(name);
  fireEvent.click(entry);
  const page = within(await screen.findByRole("region", { name: "本地缓存" }));
  expect(nav.getByRole("button", { current: "page" })).toHaveTextContent(name);
  const local = within(page.getByRole("group", { name: "本地内容" }));
  expect(local.getByRole("button", { name: "本机文件", pressed: false })).toBeVisible();
  expect(local.getByRole("button", { name: "已缓存", pressed: true })).toBeVisible();
  expect(page.getByRole("heading", { level: 1, name: "本地缓存" })).toBeVisible();
  expect(page.queryByRole("button", { name: /返回/ })).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  return page;
}

it("手机本地的两个分类都没有页头返回按钮，点底栏播放列表回到最近播放", async () => {
  renderOfflineApp(true, true);
  fireEvent.click(await screen.findByRole("button", { name: "自建列表" }));
  expect(screen.queryByRole("button", { name: "本地缓存" })).toBeNull();
  fireEvent.click(within(screen.getByLabelText("资料库导航")).getByRole("button", { name: "本地" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  const page = within(await screen.findByRole("region", { name: "本地缓存" }));
  const nav = within(screen.getByLabelText("资料库导航"));
  expect(nav.getByRole("button", { current: "page" })).toHaveTextContent("本地");
  expect(await page.findByRole("button", { name: "打开作品 离线副本" })).toBeVisible();
  expect(page.queryByRole("button", { name: /返回/ })).toBeNull();
  fireEvent.click(page.getByRole("button", { name: "本机文件" }));
  const local = within(await screen.findByRole("group", { name: "本地内容" }));
  expect(local.getByRole("button", { name: "本机文件" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByRole("button", { name: /返回/ })).toBeNull();
  fireEvent.click(local.getByRole("button", { name: "已缓存" }));
  expect(await screen.findByRole("region", { name: "本地缓存" })).toBeVisible();
  fireEvent.click(nav.getByRole("button", { name: "播放列表" }));
  expect(await screen.findByRole("region", { name: "最近播放" })).toBeVisible();
  expect(nav.getByRole("button", { current: "page" })).toHaveTextContent("播放列表");
});

it.each([
  ["打开作品 离线副本", "作品详情", "页头返回"],
  ["管理离线文件 离线副本", "管理离线文件", "页头返回"],
  ["打开作品 离线副本", "作品详情", "右滑"],
  ["管理离线文件 离线副本", "管理离线文件", "右滑"],
])("手机从「%s」的%s通过%s回到本地缓存，右滑优先切换标签再返回", async (action, section, method) => {
  const back = (button: HTMLElement, region: HTMLElement) => {
    if (method === "页头返回") return fireEvent.click(button);
    const touch = (clientX: number) => ({ identifier: 12, clientX, clientY: 264 });
    fireEvent.touchStart(region, { touches: [touch(130)] });
    fireEvent.touchMove(region, { cancelable: false, touches: [touch(295)] });
    fireEvent.touchEnd(region, { touches: [], changedTouches: [touch(295)] });
  };
  const { store } = renderOfflineApp(true, true);
  await screen.findByRole("button", { name: "打开作品 NAS 作品" });
  const page = await openOfflinePage(true);
  fireEvent.click(await page.findByRole("button", { name: action }));
  const detail = await screen.findByRole("region", { name: section });
  const nested = within(detail);
  if (section === "管理离线文件") fireEvent.click(nested.getByRole("checkbox", { name: /NAS 作品/ }));
  else await nested.findByRole("button", { name: /播放音轨 NAS 作品/ });
  back(nested.getByRole("button", { name: section === "管理离线文件" ? "返回本地缓存" : "返回作品库" }),
    detail.querySelector<HTMLElement>(".offline-files label span") ?? detail);
  const offline = within(await screen.findByRole("region", { name: "本地缓存" }));
  expect(await offline.findByRole("button", { name: action })).toBeVisible();
  expect(screen.queryByRole("region", { name: section })).toBeNull();
  expect(screen.queryByRole("region", { name: "最近播放" })).toBeNull();
  const playlists = within(screen.getByLabelText("资料库导航")).getByRole("button", { name: "播放列表" });
  back(playlists, offline.getByRole("heading", { level: 1 }));
  if (method === "右滑") {
    const local = await screen.findByRole("button", { name: "本机文件", pressed: true });
    expect(screen.queryByRole("region", { name: "最近播放" })).toBeNull();
    back(playlists, local.closest("header")!);
  }
  expect(await screen.findByRole("region", { name: "最近播放" })).toBeVisible();
  expect(screen.queryByRole("region", { name: "本地缓存" })).toBeNull();
  expect(store.remove).not.toHaveBeenCalled();
});

it.each([false, true])("本地缓存空态可直接切换回最近播放，移动端 %s", async mobile => {
  const { store } = renderOfflineApp(mobile);
  await screen.findByText("NAS 作品");
  const page = await openOfflinePage(mobile);
  expect(await page.findByText("暂无离线作品")).toBeVisible();
  expect(page.queryByRole("button", { name: /打开作品/ })).toBeNull();
  const nav = within(screen.getByLabelText("资料库导航"));
  fireEvent.click(nav.getByRole("button", { name: "播放列表" }));
  expect(await screen.findByRole("button", { name: "打开作品 NAS 作品" })).toBeVisible();
  expect(screen.queryByRole("region", { name: "本地缓存" })).toBeNull();
  expect(store.download).not.toHaveBeenCalled();
  expect(store.remove).not.toHaveBeenCalled();
});

it.each([false, true])("本地缓存从详情、文件管理返回保留搜索词和作品范围，移动端 %s", async mobile => {
  const { store } = renderOfflineApp(mobile, true);
  await screen.findByText("NAS 作品");
  const page = await openOfflinePage(mobile);
  const first = await page.findByRole("button", { name: "打开作品 离线副本" });
  expect(first.closest("article")).toHaveClass("work-card");
  expect(page.getByRole("button", { name: "打开作品 雨夜" })).toBeVisible();
  expect(page.queryByRole("button", { name: "打开作品 NAS 作品" })).toBeNull();
  const filtered = async () => {
    const results = within(await screen.findByRole("region", { name: "本地缓存" }));
    expect(await results.findByRole("searchbox", { name: "搜索作品" })).toHaveValue("副本");
    expect(await results.findByRole("button", { name: "打开作品 离线副本" })).toBeVisible();
    expect(results.queryByRole("button", { name: "打开作品 雨夜" })).toBeNull();
    return results;
  };
  fireEvent.change(page.getByRole("searchbox", { name: "搜索作品" }), { target: { value: "副本" } });
  fireEvent.click((await filtered()).getByRole("button", { name: "打开作品 离线副本" }));
  await screen.findByRole("button", { name: /播放音轨 NAS 作品/ });
  fireEvent.click(screen.getByRole("button", { name: "返回作品库" }));
  fireEvent.click((await filtered()).getByRole("button", { name: "管理离线文件 离线副本" }));
  const manager = within(await screen.findByRole("region", { name: "管理离线文件" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(manager.getByRole("checkbox", { name: /NAS 作品/ }));
  fireEvent.click(manager.getByRole("button", { name: "返回本地缓存" }));
  const returned = await filtered();
  expect(store.remove).not.toHaveBeenCalled();
  fireEvent.click(returned.getByRole("button", { name: "清空搜索" }));
  expect(await returned.findByRole("button", { name: "打开作品 雨夜" })).toBeVisible();
});

it("打开缓存选择器后才收到的详情保留原目录与勾选，并补回列表上已有的标签", async () => {
  const { bridge, nasWork, sourceFile, store } = renderOfflineApp(true);
  nasWork.metadataJson = { ...nasWork.metadataJson, genres: ["睡前"] };
  const respond = bridge.getMockImplementation()!;
  let finish!: () => void;
  bridge.mockImplementation((channel, payload) => channel !== channels.kikoeruGetWork
    ? respond(channel, payload) : new Promise(resolve => {
      finish = () => resolve({ ...nasWork, language: "zh", mediaFiles: [], metadataJson: {
        ...nasWork.metadataJson, language: "zh-CN", genres: [], voiceActors: ["晴"], totalDurationMs: 75000,
      } });
    }));
  const click = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
  await click("打开作品 NAS 作品");
  await click("缓存到本地");
  const selected = await screen.findByRole("checkbox", { name: "选择 " + sourceFile.relativePath });
  fireEvent.click(selected);
  await act(async () => finish());
  await waitFor(() => expect(document.querySelector(".work-detail-metadata")).toHaveTextContent("晴"));
  expect(selected).toBeChecked();
  await click("下载所选文件");
  await waitFor(() => expect(store.download).toHaveBeenCalledWith(expect.objectContaining({
    language: "zh", metadataPending: false,
    metadataJson: expect.objectContaining({ genres: ["睡前"], voiceActors: ["晴"], durationMs: 75000 }),
    selected: [{ id: sourceFile.id, relativePath: sourceFile.relativePath }],
  })));
});

it.each([false, true])("从原在线作品分批缓存，完成后变为勾选状态且不再重复显示缓存入口，移动端 %s", async mobile => {
  const { store, nasWork, id, file } = renderOfflineApp(mobile, true);
  const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole("button", { name }));
  await click("打开作品 NAS 作品");
  const detail = within(screen.getByRole("region", { name: "作品详情" }));
  const first = detail.getByRole("button", { name: "播放音轨 NAS 作品.mp3" });
  expect(await detail.findByText("已缓存 1 项，还可补充 1 项")).toBeVisible();
  expect(first).toHaveAccessibleDescription("已缓存到本地");
  expect(detail.getByRole("button", { name: /播放音轨 另一/ })).not.toHaveAccessibleDescription("已缓存到本地");
  await click("继续缓存");
  const picker = within(await screen.findByRole("dialog", { name: "缓存到本地" }));
  const next = await picker.findByRole("checkbox", { name: "选择 另一音轨.wav" });
  expect(picker.getAllByRole("checkbox")).toHaveLength(1);
  fireEvent.click(next);
  fireEvent.click(picker.getByRole("button", { name: "显示已缓存" }));
  expect(picker.getByRole("checkbox", { name: "选择 NAS 作品.mp3" })).toBeDisabled();
  expect(picker.getByRole("checkbox", { name: "选择 另一音轨.wav" })).toBeChecked();
  const current = await store.list(nasWork.id);
  const saved = current.albums[0];
  store.list.mockResolvedValueOnce({ ...current, albums: [{ ...saved, files: [file, { ...file, relativePath: "另一音轨.wav" }] }] });
  store.download.mockResolvedValueOnce({ id, added: 1, cancelled: false });
  await click("下载所选文件");
  expect(await picker.findByText("已全部缓存，共 2 项。")).toBeVisible();
  expect(picker.queryByRole("button", { name: "下载所选文件" })).toBeNull();
  await click("关闭本地缓存");
  const done = await detail.findByRole("button", { name: "已全部缓存" });
  expect(done).toBeDisabled();
  expect(done.querySelector("svg")).not.toBeNull();
  fireEvent.click(done);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(within(detail.getByRole("tabpanel")).getAllByTitle("已缓存到本地")).toHaveLength(2);
  expect(detail.queryByRole("button", { name: /打开本地缓存|打开已下载/ })).toBeNull();
});

it("断网时原在线库可直接点播该来源的缓存，另一库的同一番号不借用它", async () => {
  const { bridge, store, nasWork } = renderOfflineApp(false, true);
  const click = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
  await screen.findByText("NAS 作品");
  openOnlineLibrary("Kikoeru");
  await screen.findByRole("button", { name: "播放作品 NAS 作品" });
  try {
    fireEvent(window, new Event("offline"));
    await click("播放作品 NAS 作品");
    await waitFor(() => expect(document.querySelector("audio")?.src).toContain("offline.mp3"));
    expect(store.list).toHaveBeenCalledWith(nasWork.id);
    expect(bridge.mock.calls.some(([op]) => op === channels.kikoeruGetTracks)).toBe(false);
    openOnlineLibrary("ASMR.ONE");
    await click("播放作品 ASMR 作品");
    expect(await screen.findByText(/网络已断开.*重新点播/)).toBeVisible();
    expect(document.querySelector("audio")?.src).toContain("offline.mp3");
  } finally { await act(async () => { window.dispatchEvent(new Event("online")); }); }
});

it("同名音轨从 NAS 切到离线副本时只去掉缓冲区间，切回在线后恢复", async () => {
  const { sourceFile, nasWork } = renderOfflineApp(false, true);
  nasWork.lastPlayedRelativePath = sourceFile.relativePath;
  // 在线流和离线文件都可能经本机网关播放。
  const stream = "http://127.0.0.1:4554/kuma/stream.mp3";
  sourceFile.streamUrl = stream;
  const audio = document.querySelector("audio")!;
  const slider = () => screen.getByRole("slider", { name: "播放进度" });
  const buffer = () => slider().style.getPropertyValue("--buffered-ranges");
  Object.defineProperty(audio, "duration", { configurable: true, value: 120 });
  Object.defineProperty(audio, "buffered", { configurable: true, value: {
    length: 1, start: () => 30, end: () => 90,
  } });
  async function reportBuffer(url: string) {
    await waitFor(() => expect(audio.src).toBe(url));
    await act(async () => {
      fireEvent.durationChange(audio);
      audio.currentTime = 30;
      fireEvent.timeUpdate(audio);
      fireEvent.progress(audio);
    });
  }
  async function playOnline() {
    openOnlineLibrary("Kikoeru");
    fireEvent.click(await screen.findByRole("button", { name: "播放作品 NAS 作品" }));
    await reportBuffer(stream);
    expect(buffer()).toContain("25% 75%");
  }

  await playOnline();
  const page = await openOfflinePage(false);
  fireEvent.click(await page.findByRole("button", { name: "打开作品 离线副本" }));
  const track = await screen.findByRole("button", { name: /播放音轨 NAS 作品/ });
  expect(buffer()).toContain("25% 75%");
  fireEvent.click(track);
  await reportBuffer("http://127.0.0.1:4554/offline.mp3");
  expect(buffer()).toBe("");
  expect(slider().style.getPropertyValue("--range-fill")).toBe("25%");
  fireEvent.change(slider(), { target: { value: "60" } });
  expect(audio.currentTime).toBe(60);
  fireEvent.seeked(audio);
  expect(buffer()).toBe("");
  expect(slider().style.getPropertyValue("--range-fill")).toBe("50%");
  await playOnline();
});

it("启动索引晚到时本机文件仍与缓存分开，已缓存及最近播放不恢复刚删除的离线副本", async () => {
  let release!: () => void;
  let pending = new Promise<void>(resolve => { release = resolve; });
  renderOfflineApp(false, true, () => pending);
  const page = await openOfflinePage(false);
  fireEvent.click(await page.findByRole("button", { name: "管理离线文件 离线副本" }));
  fireEvent.click(await screen.findByRole("checkbox", { name: /NAS 作品/ }));
  fireEvent.click(await screen.findByRole("button", { name: /移除所选/ }));
  fireEvent.click(await screen.findByRole("button", { name: /确认移除/ }));
  await screen.findByText("已移除所选本机文件");
  await act(async () => { release(); await pending; });
  openLocalLibrary("本机文件");
  expect(screen.getByRole("button", { name: "本机文件", pressed: true })).toBeVisible();
  expect(screen.queryByRole("button", { name: "打开作品 雨夜" })).toBeNull();
  expect(screen.queryByRole("button", { name: "打开作品 离线副本" })).toBeNull();
  openLocalLibrary("已缓存");
  expect(await screen.findByRole("button", { name: "打开作品 雨夜" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "打开作品 离线副本" })).toBeNull();

  // 进入播放列表会重新读取索引。让刷新稍后返回，先检查启动索引与删除操作合并后的结果。
  pending = new Promise<void>(resolve => { release = resolve; });
  openPlaylist("最近播放");
  const recent = within(screen.getByRole("region", { name: "最近播放" }));
  expect(recent.getByRole("button", { name: "打开作品 雨夜" })).toBeVisible();
  expect(recent.queryByRole("button", { name: "打开作品 离线副本" })).toBeNull();
  await act(async () => { release(); await pending; });
});

it.each([false, true])("在另一作品播放时仅在成功移除离线副本后清理下一首，移除失败 %s", async failed => {
  const { store, id, file } = renderOfflineApp(false, true);
  if (failed) store.remove.mockRejectedValueOnce(new Error("文件正在使用"));
  const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole("button", { name }));
  await click("打开作品 ASMR 作品");
  await click(/播放音轨 ASMR 作品/);
  await click("返回作品库");
  const page = await openOfflinePage(false);
  fireEvent.click(await page.findByRole("button", { name: "打开作品 离线副本" }));
  fireEvent.contextMenu(await screen.findByRole("button", { name: /播放音轨 NAS 作品/ }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "下一首播放" }));
  await click("返回作品库");
  await click("播放队列");
  expect(await screen.findByRole("button", { name: /播放队列第 2 项.*NAS 作品/ })).toBeVisible();
  await click("播放队列");
  await click("管理离线文件 离线副本");
  fireEvent.click(await screen.findByRole("checkbox", { name: /NAS 作品/ }));
  await click(/移除所选/);
  await click(/确认移除/);
  await waitFor(() => expect(store.remove).toHaveBeenCalledWith(id, [file.relativePath]));
  await screen.findByText(failed ? "文件正在使用" : "已移除所选本机文件");
  await click("播放队列");
  expect(await screen.findByRole("button", { name: /播放队列第 1 项.*ASMR 作品/ })).toHaveAttribute("aria-pressed", "true");
  const next = screen.queryByRole("button", { name: /播放队列第 2 项/ });
  if (failed) expect(next).toBeVisible();
  else expect(next).toBeNull();
});

it.each([
  { mobile: false, failed: false },
  { mobile: true, failed: true },
])("关闭后完成的离线任务不会把结果带到另一来源的同编号作品，移动端 $mobile，失败 $failed", async ({ mobile, failed }) => {
  const { store, sourceFile } = renderOfflineApp(mobile);
  let finish!: () => void;
  store.download.mockImplementationOnce(() => new Promise((resolve, reject) => {
    finish = () => failed ? reject(new Error("下载中断")) : resolve({ id: "local:offline:nas", added: 1, cancelled: false });
  }));
  const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole("button", { name }));
  await click("打开作品 NAS 作品");
  await click("缓存到本地");
  fireEvent.click(await screen.findByRole("checkbox", { name: "选择 " + sourceFile.relativePath }));
  await click("下载所选文件");
  await waitFor(() => expect(store.download).toHaveBeenCalled());
  await click("关闭本地缓存");
  await click("返回作品库");
  await act(async () => finish());
  const message = failed ? "下载中断" : "已离线保存 1 个文件";
  await screen.findByText("「NAS 作品」" + message);
  await click("打开作品 ASMR 作品");
  await click("缓存到本地");
  const other = within(await screen.findByRole("dialog", { name: "缓存到本地" }));
  await other.findByRole("checkbox", { name: "选择 ASMR 作品.mp3" });
  expect(other.queryByText(message)).toBeNull();
  expect(other.queryByRole("button", { name: /打开已下载/ })).toBeNull();
});

it.each([false, true])("按需离线只提交所选，从离线作品详情返回同一页面并逐项移除，移动端 %s", async mobile => {
  const { bridge, store: { download, remove }, id, file, nasWork, sourceFile } = renderOfflineApp(mobile);
  const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole("button", { name }));
  await click("打开作品 NAS 作品");
  await click("缓存到本地");
  const chooser = within(await screen.findByRole("dialog", { name: "缓存到本地" }));
  const checkbox = await chooser.findByRole("checkbox", { name: "选择 " + sourceFile.relativePath });
  expect(checkbox).not.toBeChecked();
  fireEvent.click(checkbox);
  expect(chooser.getByRole("checkbox", { name: "选择 另一音轨.wav" })).not.toBeChecked();
  await click("下载所选文件");
  await chooser.findByText("已离线保存 1 个文件");
  expect(chooser.queryByRole("button", { name: /打开已下载/ })).toBeNull();
  expect(download).toHaveBeenCalledWith(expect.objectContaining({
    workId: nasWork.id, upstreamId: "100001",
    selected: [{ id: sourceFile.id, relativePath: sourceFile.relativePath }],
  }));
  await click("关闭本地缓存");
  await click("返回作品库");
  const page = await openOfflinePage(mobile);
  bridge.mockClear();
  fireEvent.click(await page.findByRole("button", { name: "打开作品 离线副本" }));
  expect(await screen.findByRole("heading", { name: "离线副本" })).toBeVisible();
  await screen.findByRole("button", { name: /播放音轨 NAS 作品/ });
  expect(bridge).toHaveBeenCalledWith(channels.libraryWorkFiles, id);
  expect(bridge.mock.calls.some(([channel]) => channel === channels.kikoeruGetTracks)).toBe(false);
  expect(screen.queryByRole("button", { name: "缓存到本地" })).toBeNull();
  await click("返回作品库");
  const returned = within(await screen.findByRole("region", { name: "本地缓存" }));
  expect(await returned.findByRole("button", { name: "打开作品 离线副本" })).toBeVisible();
  fireEvent.click(returned.getByRole("button", { name: "管理离线文件 离线副本" }));
  fireEvent.click(await screen.findByRole("checkbox", { name: /NAS 作品/ }));
  expect(screen.queryByRole("dialog")).toBeNull();
  await click(/移除所选/);
  expect(remove).not.toHaveBeenCalled();
  await click(/确认移除/);
  await waitFor(() => expect(remove).toHaveBeenCalledWith(id, [file.relativePath]));
  const empty = within(await screen.findByRole("region", { name: "本地缓存" }));
  expect(await empty.findByText("暂无离线作品")).toBeVisible();
  expect(empty.queryByRole("button", { name: "打开作品 离线副本" })).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
});

describe("离开后完成的操作", () => {
  const nav = () => within(screen.getByLabelText("资料库导航"));
  const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole("button", { name }));
  const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
  const target = "https://api.asmr-300.com";
  function defer(channel: string, mobile: boolean, loggedIn = true) {
    const {invoke: original, ...data} = installBridge({ loggedIn });
    let done!: () => void;
    const blocked = new Promise<void>(resolve => { done = resolve; });
    const invoke = vi.fn(async (c: string, p?: unknown) => {
      if (c === channel) {
        await blocked;
        if (c === channels.collectionCreate) return { id: 8, name: "通勤", workIds: [] };
      }
      return original(c, p);
    });
    Object.assign(window.dlsitePlayer, {invoke, supportsVoiceComics:false, isTauri:true, isMobile:mobile,
      platform: mobile ? "ios" : "darwin"});
    const view = render(<App />);
    return {invoke, ...data, ...view, done};
  }

  it.each([true, false])("新建列表时打开新详情，回执不改页面也不依赖第二次读取 · 移动端 %s", async mobile => {
    const {invoke, done} = defer(channels.collectionCreate, mobile);
    await screen.findByText("ASMR 作品");
    openPlaylist("自建列表");
    await click("新建列表");
    change("新列表名称", "通勤");
    await click("创建");
    openPlaylist("最近播放");
    await click("打开作品 NAS 作品");
    await screen.findByRole("button", {name:/播放音轨 NAS 作品/});
    await act(async () => done());
    expect(screen.getByRole("region", {name:"作品详情"})).toBeVisible();
    expect(screen.getByText("已创建列表「通勤」")).toBeVisible();
    expect(invoke.mock.calls.filter(([c]) => c === channels.collectionList)).toHaveLength(1);
    await click("返回作品库");
    openPlaylist("自建列表");
    await click(/^通勤/);
    expect(await screen.findByRole("heading", {name:"通勤"})).toBeVisible();
  });

  it.each([true, false])("旧登录回执不抢新表单或覆盖地址 · 移动端 %s", async mobile => {
    const {invoke, done} = defer(channels.kikoeruConnect, mobile, false);
    await screen.findByText("ASMR 作品");
    openOnlineLibrary("ASMR.ONE");
    const catalog = within(screen.getByRole("region", { name: "ASMR.ONE 作品库" }));
    expect(catalog.getByRole("button", { name: "在线列表" })).toBeVisible();
    expect(catalog.getByRole("button", { name: "设置" })).toBeVisible();
    fireEvent.click(await catalog.findByRole("button", { name: "登录" }));
    change("ASMR.ONE 用户名", "listener");
    change("ASMR.ONE 密码", "test-only");
    await click("登录并连接 ASMR.ONE");
    await waitFor(() => expect(invoke.mock.calls.some(([c]) => c === channels.kikoeruConnect)).toBe(true));
    if (mobile) {
      await click("返回设置");
      fireEvent.click(within(await screen.findByLabelText("服务和存储")).getByRole("button", {name:"Kikoeru"}));
    }
    await click("添加Kikoeru 服务器");
    change("服务器地址", "http://draft.invalid:8080");
    await act(async () => done());
    await waitFor(() => expect(screen.getByLabelText("服务器地址")).toHaveValue("http://draft.invalid:8080"));
    expect(nav().getByRole("button", {name:"设置"})).toHaveAttribute("aria-current", "page");
  });

  it("离线点击点播、连接，离开后不会在联网时才执行", async () => {
    const {invoke} = defer("unused", false);
    await screen.findByText("ASMR 作品");
    openOnlineLibrary("Kikoeru");
    await screen.findByRole("button",{name:"播放作品 NAS 作品"});
    try {
      fireEvent(window, new Event("offline"));
      await click("播放作品 NAS 作品");
      expect(await screen.findByText(/网络已断开.*重新点播/)).toBeVisible();
      await click("服务器设置");
      await click("编辑Kikoeru 服务器");
      await click("保存并连接");
      await waitFor(() => expect(screen.getByRole("button",{name:"保存并连接"})).toBeEnabled());
      openPlaylist("最近播放");
    } finally {
      await act(async () => { window.dispatchEvent(new Event("online")); });
    }
    expect(invoke.mock.calls.some(([c]) => c === channels.kikoeruConnect || c === channels.kikoeruGetTracks)).toBe(false);
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  });

  it.each(["取消切换", "播放结束", "立即切换"])("手选播放节点先保留当前声音，允许%s", async mode => {
    const {bridge} = renderOfflineApp(false, true);
    await click("打开作品 ASMR 作品");
    await click(/播放音轨 ASMR 作品/);
    await screen.findByRole("button",{name:"暂停"});
    await click("返回作品库");
    const page = await openOfflinePage(false);
    fireEvent.click(await page.findByRole("button",{name:"打开作品 离线副本"}));
    fireEvent.contextMenu(await screen.findByRole("button",{name:/播放音轨 NAS 作品/}));
    fireEvent.click(await screen.findByRole("menuitem",{name:"下一首播放"}));
    await click("返回作品库");
    await click("设置");
    await click("账号与节点");
    const calls = () => bridge.mock.calls.filter(([c])=>c===channels.kikoeruConnect);
    const audio = document.querySelector("audio")!;
    change("ASMR.ONE 节点", target);
    await screen.findByText(/播放结束或切到其他来源后/);
    const submit = screen.getByRole("button", { name: /连接 ASMR.ONE$/ });
    expect(submit).toBeDisabled();
    fireEvent.submit(submit.closest("form")!);
    expect(calls()).toHaveLength(0);
    expect(audio.paused).toBe(false);
    if (mode === "取消切换") {
      await click(mode);
      await click("停止播放");
      expect(calls()).toHaveLength(0);
    } else if (mode === "播放结束") {
      await click("暂停");
      expect(audio.paused).toBe(true);
      fireEvent.pause(audio);
      expect(calls()).toHaveLength(0);
      await click("播放");
      fireEvent.ended(audio);
      await waitFor(() => expect(calls()).toHaveLength(1));
      expect(nav().getByRole("button", {name:"设置"})).toHaveAttribute("aria-current", "page");
      expect(audio.src).toContain("offline.mp3");
      expect(audio.paused).toBe(false);
    } else {
      await click(mode);
      await waitFor(() => expect(calls()).toHaveLength(1));
      await waitFor(() => expect(audio.src).toContain("offline.mp3"));
      expect(audio.paused).toBe(true);
      await click("播放队列");
      expect(await screen.findByRole("button", { name: /播放队列第 1 项.*NAS 作品/ })).toBeVisible();
      expect(screen.queryByRole("button", { name: /播放队列第 2 项/ })).toBeNull();
    }
    if (mode !== "取消切换") {
      expect(calls()[0][1]).toMatchObject({ serverUrl: target, manualAsmrNode: true });
    }
  });
});
