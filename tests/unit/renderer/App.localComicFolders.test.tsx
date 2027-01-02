import { onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import App from "../../../src/renderer/App";
import type { LibraryWorkSummary } from "../../../src/shared/types";
import { voiceComicEnabledSettingKey, voiceComicMetadataKey } from "../../../src/shared/voiceComics";

const originalFolder = "RJ01234567 [日文] 自存";
const translationFolder = "译制合集";
const serviceUrl = "https://comic.example.test";
const localSource = "本地音声漫画";
const remoteSource = "远程音声漫画";
const makeVideo = (key: string, relativePath: string, source = "local") => {
  const id = `voice-comic:${source}:media:voice-comic-file-${key.repeat(64)}`;
  return { id, path: id, type: "video" as const, relativePath, durationMs: null,
    url: `http://127.0.0.1:45678/kuma/${"f".repeat(32)}/${key.repeat(80)}/file.mp4` };
};
const original = makeVideo("a", "原版/自存-1.mp4");
const translation = makeVideo("b", "汉化/自存-2.mp4");
const extra = makeVideo("c", "海岸.mp4");
const nas = makeVideo("d", "NAS.mp4", "server");

function comic(code: string, title: string, tag: string, mediaFiles: typeof original[], source = "local"): LibraryWorkSummary {
  return {
    id: `voice-comic:${source}:work:voice-comic:${code}`, title, rjCode: code, externalId: code, creator: null,
    language: "unknown", sourceType: "manual", workKind: "folder", rootPaths: [], coverPath: null,
    audioCount: 0, imageCount: 0, videoCount: mediaFiles.length, hasSubtitles: false, progress: 0, lastPlayedAt: null,
    mediaFiles, subtitleFiles: [], metadataJson: { provider: "voice-comic", voiceComicSourceId: source, tags: [tag],
      voiceComicEditions: Object.fromEntries(mediaFiles.map(file => [file.id, file === translation ? "translated" : "original"])) },
  };
}

function start({ mobile = false, configured = false, enabled = configured, roots = 0, online = false, localError = false }: {
  mobile?: boolean; configured?: boolean; enabled?: boolean; roots?: number; online?: boolean; localError?: boolean;
} = {}) {
  onlineManager.setOnline(online);
  const settings = new Map<string, boolean>([[voiceComicEnabledSettingKey, enabled]]);
  const folders = new Set(Array.from({ length: roots }, (_, index) => index + 1));
  let rescanned = false;
  let enriched = false;
  const localRows = () => {
    const videos = [...folders].map(id => id === 1 ? original : translation);
    if (!videos.length) return [];
    const rows = [comic("RJ01234567", enriched ? "星光来信" : "自存", enriched ? "星空" : "日常", videos)];
    if (rescanned && folders.has(1)) rows.push(comic("RJ01234568", "海边", "旅行", [extra]));
    return rows;
  };
  const index = () => ({
    roots: [...folders].map(id => {
      const name = id === 1 ? originalFolder : translationFolder;
      return { id, name, path: mobile ? "" : "/comics/" + name, workCount: id === 1 && rescanned ? 2 : 1, imported: mobile };
    }),
    workCount: localRows().length,
  });
  const pick = vi.fn(async (): Promise<ReturnType<typeof index> | { cancelled: true }> => {
    folders.add(folders.has(1) ? 2 : 1);
    return index();
  });
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    switch (channel) {
      case channels.settingsGet: return settings.get(String(payload)) ?? null;
      case channels.settingsUpdate: {
        const { key, value } = payload as { key: string; value: boolean };
        settings.set(key, value);
        return { ok: true };
      }
      case channels.voiceComicGetConfig: return { configured, sourceId: configured ? "server" : null,
        serviceUrl: configured ? serviceUrl : "", hasToken: configured };
      case channels.voiceComicGetConnection: return { configured, needsSetup: !configured,
        serviceUrl: configured && settings.get(voiceComicEnabledSettingKey) ? serviceUrl : "" };
      case channels.voiceComicSetup: {
        const input = payload as { serviceUrl: string; token: string };
        if (input.serviceUrl !== serviceUrl || input.token !== "test-key") return { error: "地址或密钥错误" };
        configured = true;
        return { connection: { configured, needsSetup: false, serviceUrl } };
      }
      case channels.voiceComicGetScanStatus: return { running: false, lastStartedAt: null, lastCompletedAt: null, lastError: null };
      case channels.voiceComicLocalRoots: return index();
      case channels.voiceComicAddLocalFolder: return pick();
      case channels.voiceComicLocalRescan: rescanned = true; return index();
      case channels.voiceComicLocalRemove: folders.delete((payload as { rootId: number }).rootId); return index();
      case channels.voiceComicLocalEnrich: enriched = true; return { updated: 1, more: false };
      case channels.voiceComicRememberWork: return { lastPlayedAt: "2026-12-01T03:00:00.000Z" };
      case channels.playbackSaveState: return { ok: true };
      case channels.voiceComicListWorks: case channels.voiceComicLocalList: {
        const { mode, sourceId, ids } = payload as { mode: string; sourceId: string; ids?: string[] };
        const local = channel === channels.voiceComicLocalList;
        if (sourceId !== (local ? "local" : "server")) throw new Error("漫画来源错误");
        if (local && localError) throw new Error("本地索引读取失败");
        const rows = local ? localRows() : [comic("RJ01234567", "远程作品", "漫画", [nas], "server")];
        if (mode === "page") return { items: rows, nextCursor: null, totalCount: rows.length };
        if (mode === "index") return rows.map(row => ({ ...row, mediaFiles: row.mediaFiles.map(({ id, type }) => ({ id, type })) }));
        if (mode === "selection") return rows.filter(row => ids?.includes(row.id));
        throw new Error("未知读取方式");
      }
      case channels.voiceComicRecentWorks: case channels.libraryListRoots: case channels.libraryListWorks:
      case channels.favoriteList: case channels.collectionList: case channels.kikoeruAccounts: return [];
      default: return null;
    }
  });
  vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: mobile, platform: mobile ? "ios" : "darwin",
    supportsVoiceComics: true, supportsLocalComics: true, invoke, on: () => () => {} });
  const calls = (channel: string) => invoke.mock.calls.filter(([name]) => name === channel);
  return { ...render(<App />), invoke, calls, pick };
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: true });
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: false });
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
});
afterEach(async () => {
  cleanup();
  await Promise.resolve();
  onlineManager.setOnline(true);
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const button = (name: string | RegExp) => screen.findByRole("button", { name });
const card = (title: string) => button("查看作品 " + title);
const click = async (name: string | RegExp) => fireEvent.click(await button(name));
const navigate = async (name: string) =>
  fireEvent.click(await within(screen.getByLabelText("资料库导航")).findByRole("button", { name }));
const localGuide = () => screen.findByRole("heading", { name: "从文件夹添加漫画" });
const remoteGuide = () => screen.findByRole("heading", { name: "连接音声漫画服务" });
const source = (name: string) => within(screen.getByRole("group", { name: "音声漫画来源" })).getByRole("button", { name });
const manage = async () => {
  const name = window.dlsitePlayer.isMobile ? "来源设置" : "管理文件夹";
  await click(name);
  return within(await screen.findByRole("dialog", { name }));
};
const rescan = async () => fireEvent.click((await manage()).getByRole("button", { name: "重新扫描" }));

async function remoteDialog() {
  await click(remoteSource);
  expect(await remoteGuide()).toBeVisible();
  expect(source(remoteSource)).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByRole("dialog")).toBeNull();
  await click("连接服务");
  return within(await screen.findByRole("dialog", { name: remoteSource }));
}

async function openRemote() {
  const dialog = await remoteDialog();
  const address = await dialog.findByLabelText("服务地址");
  fireEvent.change(address, { target: { value: serviceUrl } });
  return dialog;
}

function brokenRemote(mobile: boolean, initialError: string) {
  const view = start({ mobile, enabled: true, online: true });
  const original = view.invoke.getMockImplementation()!;
  let failure = initialError;
  view.invoke.mockImplementation(async (op, input) => {
    if (failure && (op === channels.voiceComicGetConfig || op === channels.voiceComicGetConnection
      || op === channels.voiceComicRecentWorks)) throw new Error(failure);
    const result = await original(op, input);
    if (op === channels.voiceComicSetup && input && (input as { token: string }).token === "test-key") failure = "";
    return result;
  });
  return { ...view, unlock: () => { failure = ""; } };
}

it.each([true, false])("连接损坏时明确选择重新填写，取消和验证失败不清空原资料，移动端 %s", async mobile => {
  const { calls } = brokenRemote(mobile, "VOICE_COMIC_PROFILE_UNREADABLE");
  expect(await screen.findByText(/无法读取已保存的漫画连接/)).toBeVisible();
  await navigate("音声漫画");
  const dialog = await remoteDialog();
  expect(await dialog.findByRole("alert")).toHaveTextContent("原设置仍保留");
  fireEvent.click(dialog.getByRole("button", { name: "重新填写" }));
  expect(dialog.getByLabelText("服务地址")).toHaveValue("");
  expect(dialog.getByLabelText("访问密钥")).toBeRequired();
  fireEvent.click(dialog.getByRole("button", { name: "取消" }));
  expect(calls(channels.voiceComicSetup)).toHaveLength(0);
  fireEvent.click(dialog.getByRole("button", { name: "重新填写" }));
  fireEvent.change(dialog.getByLabelText("服务地址"), { target: { value: serviceUrl } });
  fireEvent.change(dialog.getByLabelText("访问密钥"), { target: { value: "wrong" } });
  fireEvent.click(dialog.getByRole("button", { name: "连接服务" }));
  expect(await dialog.findByRole("alert")).toHaveTextContent("地址或密钥错误");
  expect(dialog.getByLabelText("服务地址")).toHaveValue(serviceUrl);
  expect(calls(channels.voiceComicListWorks)).toHaveLength(0);
  fireEvent.change(dialog.getByLabelText("访问密钥"), { target: { value: "test-key" } });
  fireEvent.click(dialog.getByRole("button", { name: "连接服务" }));
  expect(await card("远程作品")).toBeVisible();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(calls(channels.voiceComicSetup).at(-1)?.[1]).toEqual({ serviceUrl, token: "test-key", recoverUnreadable: true });
});

it("系统安全存储暂时不可用只允许重试，恢复后能正常填写地址", async () => {
  const { unlock, calls } = brokenRemote(true, "系统安全存储不可用，请解锁钥匙串或凭据管理器后重试。");
  expect(await screen.findByText(/暂时无法读取漫画连接，请解锁设备/)).toBeVisible();
  await navigate("音声漫画");
  const dialog = await remoteDialog();
  expect(await dialog.findByRole("alert")).toHaveTextContent("解锁设备");
  expect(dialog.queryByRole("button", { name: "重新填写" })).toBeNull();
  unlock();
  fireEvent.click(dialog.getByRole("button", { name: "重试" }));
  expect(await dialog.findByLabelText("服务地址")).toBeVisible();
  expect(calls(channels.voiceComicSetup)).toHaveLength(0);
});

it.each([false, true])("首次切换漫画来源只显示引导，确认添加文件夹后才自动启用并离线进入，移动端 %s", async mobile => {
  const { invoke, calls, pick } = start({ mobile });
  await click("打开音声漫画");
  expect(await localGuide()).toBeVisible();
  expect(source(localSource)).toHaveAttribute("aria-pressed", "true");
  await click(remoteSource);
  expect(await remoteGuide()).toBeVisible();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(calls(channels.voiceComicGetConnection)).toHaveLength(0);
  await click(localSource);
  expect(await localGuide()).toBeVisible();
  expect(localStorage.getItem("voiceComic.source")).toBeNull();
  expect(pick).not.toHaveBeenCalled();
  expect(calls(channels.settingsUpdate)).toHaveLength(0);
  await click("添加文件夹");
  expect(await card("自存")).toBeVisible();
  expect(source(localSource)).toHaveAttribute("aria-pressed", "true");
  expect(source(remoteSource)).toHaveAttribute("aria-pressed", "false");
  expect(invoke).toHaveBeenCalledWith(channels.voiceComicAddLocalFolder);
  expect(invoke).toHaveBeenCalledWith(channels.settingsUpdate, { key: voiceComicEnabledSettingKey, value: true });
  expect(calls(channels.voiceComicSetup)).toHaveLength(0);
  expect(calls(channels.voiceComicListWorks)).toHaveLength(0);
  expect(screen.queryByRole("button", { name: "更新作品目录" })).toBeNull();
  expect((await manage()).getByText(originalFolder)).toBeVisible();
  expect(screen.getByRole("switch", { name: "在线补全资料" })).toBeChecked();
});

async function addComicFromDesktop() {
  await click("添加文件夹");
  fireEvent.click(await screen.findByRole("radio", { name: /^本地音声漫画/ }));
  await click("选择文件夹");
}

it("桌面通用添加入口选取漫画文件夹失败时，原页面仍能看到错误", async () => {
  const { pick, calls } = start();
  const message = "无法打开所选漫画目录";
  pick.mockRejectedValueOnce(new Error(message));
  await addComicFromDesktop();
  expect(await screen.findByText(message)).toBeVisible();
  expect(screen.queryByRole("region", { name: "音声漫画作品库" })).toBeNull();
  expect(calls(channels.settingsUpdate)).toHaveLength(0);
});

it("桌面从添加文件夹选择本地音声漫画，只授权给漫画库", async () => {
  const { calls } = start();
  await addComicFromDesktop();
  expect(await card("自存")).toBeVisible();
  expect(calls(channels.voiceComicAddLocalFolder)).toHaveLength(1);
  expect(calls(channels.libraryScan)).toHaveLength(0);
  expect(calls(channels.voiceComicSetup)).toHaveLength(0);
});

it("首次选择取消或失败留在本地引导页，不启用漫画，重试后才进入", async () => {
  const { pick, calls } = start();
  pick.mockResolvedValueOnce({ cancelled: true }).mockRejectedValueOnce(new Error("无法读取所选文件夹"));
  await click("打开音声漫画");
  await click("添加文件夹");
  await waitFor(() => expect(screen.getByRole("button", { name: localSource })).toBeEnabled());
  expect(pick).toHaveBeenCalledTimes(1);
  expect(await localGuide()).toBeVisible();
  await click("添加文件夹");
  expect(await screen.findByText("无法读取所选文件夹")).toBeVisible();
  expect(await localGuide()).toBeVisible();
  expect(calls(channels.settingsUpdate)).toHaveLength(0);
  expect(localStorage.getItem("voiceComic.source")).toBeNull();
  expect(calls(channels.voiceComicLocalList)).toHaveLength(0);
  await click("添加文件夹");
  expect(await card("自存")).toBeVisible();
});

it.each([false, true])("从设置选择来源，首扫前关闭在线补全，联网打开详情只读本地信息，移动端 %s", async mobile => {
  const { invoke, calls } = start({ mobile, online: true });
  await navigate("设置");
  if (mobile) await click("音声漫画");
  await click("选择来源");
  expect(await localGuide()).toBeVisible();
  const toggle = await screen.findByRole("switch", { name: "在线补全资料" });
  await waitFor(() => expect(toggle).toBeChecked());
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle).not.toBeChecked());
  expect(invoke).toHaveBeenCalledWith(channels.settingsUpdate, { key: voiceComicMetadataKey, value: false });
  await click("添加文件夹");
  fireEvent.click(await card("自存"));
  expect(await button("按标签筛选 日常")).toBeVisible();
  // Allow the background metadata queue's 350 ms initial delay to elapse.
  await act(() => new Promise<void>(resolve => setTimeout(resolve, 450)));
  expect(calls(channels.voiceComicLocalEnrich)).toHaveLength(0);
  expect(calls(channels.voiceComicDlsiteTags)).toHaveLength(0);
  await click("返回音声漫画");
  await manage();
  expect(screen.getByRole("switch", { name: "在线补全资料" })).not.toBeChecked();
});

it("默认补全刷新标题和标签，同时保持原文件夹名与两个播放版本的文件名", async () => {
  const { invoke } = start({ enabled: true, roots: 2, online: true });
  await navigate("音声漫画");
  fireEvent.click(await card("星光来信"));
  expect(invoke).toHaveBeenCalledWith(channels.voiceComicLocalEnrich);
  expect(await button("按标签筛选 星空")).toBeVisible();
  expect(await button(/播放日文原版.*原版\/自存-1\.mp4/)).toBeVisible();
  expect(await button(/播放汉化版.*汉化\/自存-2\.mp4/)).toBeVisible();
  await click("返回音声漫画");
  await manage();
  expect(await screen.findByText("/comics/" + originalFolder)).toBeVisible();
  expect(screen.getByText("/comics/" + translationFolder)).toBeVisible();
});

it("离线按版本和标签筛选，搜索编号时只向本机索引请求命中作品", async () => {
  const { calls, invoke } = start({ enabled: true, roots: 2 });
  await navigate("音声漫画");
  await card("自存");
  await rescan();
  await card("海边");
  await click("汉化版");
  await waitFor(() => expect(screen.queryByRole("button", { name: "查看作品 海边" })).toBeNull());
  fireEvent.click(await card("自存"));
  await click("按标签筛选 日常");
  await click("清除标签筛选 日常");
  await click("全部");
  await card("海边");
  fireEvent.change(screen.getByLabelText("搜索音声漫画"), { target: { value: "RJ01234568" } });
  await waitFor(() => expect(screen.queryByRole("button", { name: "查看作品 自存" })).toBeNull());
  expect(await card("海边")).toBeVisible();
  expect(invoke).toHaveBeenCalledWith(channels.voiceComicLocalList, { mode: "index", sourceId: "local" });
  expect(invoke).toHaveBeenCalledWith(channels.voiceComicLocalList,
    { mode: "selection", sourceId: "local", ids: ["voice-comic:local:work:voice-comic:RJ01234568"] });
  expect(calls(channels.voiceComicListWorks)).toHaveLength(0);
  expect(calls(channels.voiceComicLocalEnrich)).toHaveLength(0);
});

it.each([false, true])("首次连接远程音声漫画，取消或失败都不启用，重试成功后才载入远程作品，移动端 %s", async mobile => {
  const { invoke, calls, pick } = start({ mobile, online: true });
  await click("打开音声漫画");
  const cancelled = await openRemote();
  fireEvent.click(cancelled.getByRole("button", { name: "取消" }));
  expect(await remoteGuide()).toBeVisible();
  expect(calls(channels.voiceComicSetup)).toHaveLength(0);
  const dialog = await openRemote();
  fireEvent.change(dialog.getByLabelText("访问密钥"), { target: { value: "incorrect" } });
  fireEvent.click(dialog.getByRole("button", { name: "连接服务" }));
  expect(await dialog.findByRole("alert")).toHaveTextContent("地址或密钥错误");
  expect(calls(channels.settingsUpdate)).toHaveLength(0);
  expect(calls(channels.voiceComicListWorks)).toHaveLength(0);
  expect(localStorage.getItem("voiceComic.source")).toBeNull();
  fireEvent.change(dialog.getByLabelText("访问密钥"), { target: { value: "test-key" } });
  fireEvent.click(dialog.getByRole("button", { name: "连接服务" }));
  expect(await card("远程作品")).toBeVisible();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(source(remoteSource)).toHaveAttribute("aria-pressed", "true");
  expect(invoke).toHaveBeenCalledWith(channels.voiceComicSetup, { serviceUrl, token: "test-key", firstSetup: true });
  expect(invoke).toHaveBeenCalledWith(channels.settingsUpdate, { key: voiceComicEnabledSettingKey, value: true });
  expect(calls(channels.voiceComicSetup)).toHaveLength(2);
  expect(pick).not.toHaveBeenCalled();
});

it.each([false, true])("取消连接停留在远程引导并保留本地偏好，连接成功后重启记住选择，移动端 %s", async mobile => {
  const { unmount, calls, pick } = start({ mobile, online: true });
  await click("打开音声漫画");
  await click("添加文件夹");
  await card("自存");
  const cancelled = await openRemote();
  fireEvent.click(cancelled.getByRole("button", { name: "取消" }));
  expect(await remoteGuide()).toBeVisible();
  expect(source(remoteSource)).toHaveAttribute("aria-pressed", "true");
  expect(localStorage.getItem("voiceComic.source")).toBe("local");
  fireEvent.click(source(localSource));
  expect(await button(/^查看作品 (自存|星光来信)$/)).toBeVisible();
  expect(calls(channels.voiceComicSetup)).toHaveLength(0);
  const dialog = await openRemote();
  fireEvent.change(dialog.getByLabelText("访问密钥"), { target: { value: "test-key" } });
  fireEvent.click(dialog.getByRole("button", { name: "连接服务" }));
  expect(await card("远程作品")).toBeVisible();
  expect(source(remoteSource)).toHaveAttribute("aria-pressed", "true");
  expect(localStorage.getItem("voiceComic.source")).toBe("nas");
  expect(calls(channels.voiceComicSetup)).toEqual([[channels.voiceComicSetup, { serviceUrl, token: "test-key" }]]);
  fireEvent.click(source(localSource));
  expect(await button(/^查看作品 (自存|星光来信)$/)).toBeVisible();
  expect(localStorage.getItem("voiceComic.source")).toBe("local");
  unmount();
  render(<App />);
  await navigate("音声漫画");
  expect(await button(/^查看作品 (自存|星光来信)$/)).toBeVisible();
  expect(source(localSource)).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(source(remoteSource));
  expect(await card("远程作品")).toBeVisible();
  expect(calls(channels.voiceComicSetup)).toHaveLength(1);
  expect(pick).toHaveBeenCalledOnce();
});

it("切回远程音声漫画后不残留本地读取错误", async () => {
  const { calls } = start({ configured: true, roots: 1, online: true, localError: true });
  await navigate("音声漫画");
  await card("远程作品");
  fireEvent.click(source(localSource));
  expect(await screen.findByRole("alert")).toHaveTextContent(/读取失败/);
  fireEvent.click(source(remoteSource));
  expect(await card("远程作品")).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(calls(channels.voiceComicSetup)).toHaveLength(0);
});

it("停用后选择远程音声漫画，确认使用已有连接才启用，不必重新输入地址和密钥", async () => {
  const { invoke, calls } = start({ configured: true, enabled: false, online: true });
  await click("打开音声漫画");
  const dialog = await remoteDialog();
  const enable = await dialog.findByRole("button", { name: "使用已保存的连接" });
  expect(invoke).toHaveBeenCalledWith(channels.voiceComicGetConnection, { firstSetup: true });
  expect(dialog.queryByLabelText("访问密钥")).toBeNull();
  expect(calls(channels.settingsUpdate)).toHaveLength(0);
  fireEvent.click(enable);
  expect(await card("远程作品")).toBeVisible();
  expect(source(remoteSource)).toHaveAttribute("aria-pressed", "true");
  expect(invoke).toHaveBeenCalledWith(channels.settingsUpdate, { key: voiceComicEnabledSettingKey, value: true });
  expect(calls(channels.voiceComicSetup)).toHaveLength(0);
});

it("移除最后一个本地文件夹后直接回到已保存的远程音声漫画", async () => {
  localStorage.setItem("voiceComic.source", "local");
  const { invoke, calls } = start({ configured: true, roots: 1, online: true });
  await navigate("音声漫画");
  await card("自存");
  await manage();
  await click("移除 " + originalFolder);
  await click("确认移除");
  expect(await card("远程作品")).toBeVisible();
  expect(source(remoteSource)).toHaveAttribute("aria-pressed", "true");
  expect(invoke).toHaveBeenCalledWith(channels.voiceComicLocalRemove, { rootId: 1 });
  expect(calls(channels.voiceComicSetup)).toHaveLength(0);
  expect(calls(channels.voiceComicStartScan)).toHaveLength(0);
});

it.each([false, true])("本地引导取消或读取失败保留远程偏好，可以返回原作品库，移动端 %s", async mobile => {
  localStorage.setItem("voiceComic.source", "nas");
  const { calls, pick } = start({ mobile, configured: true, online: true });
  await navigate("音声漫画");
  await card("远程作品");
  pick.mockResolvedValueOnce({ cancelled: true }).mockRejectedValueOnce(new Error("文件夹访问被拒绝"));
  fireEvent.click(source(localSource));
  expect(await localGuide()).toBeVisible();
  expect(pick).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "查看作品 远程作品" })).toBeNull();
  await click("添加文件夹");
  await waitFor(() => expect(source(localSource)).toBeEnabled());
  expect(pick).toHaveBeenCalledOnce();
  expect(localStorage.getItem("voiceComic.source")).toBe("nas");
  expect(source(localSource)).toHaveAttribute("aria-pressed", "true");
  expect(await localGuide()).toBeVisible();
  await click("添加文件夹");
  expect(await screen.findByRole("alert")).toHaveTextContent("文件夹访问被拒绝");
  expect(localStorage.getItem("voiceComic.source")).toBe("nas");
  expect(source(localSource)).toHaveAttribute("aria-pressed", "true");
  expect(await localGuide()).toBeVisible();
  fireEvent.click(source(remoteSource));
  expect(await card("远程作品")).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(pick).toHaveBeenCalledTimes(2);
  expect(calls(channels.voiceComicLocalList)).toHaveLength(0);
  expect(calls(channels.voiceComicSetup)).toHaveLength(0);
});

it.each([false, true])("添加失败后离开本地引导，重新进入时回到远程库且不残留本地错误，移动端 %s", async mobile => {
  const { pick } = start({ mobile, configured: true, online: true });
  const message = "文件夹访问被拒绝";
  pick.mockRejectedValueOnce(new Error(message));
  await navigate("音声漫画");
  await card("远程作品");
  fireEvent.click(source(localSource));
  expect(await localGuide()).toBeVisible();
  expect(pick).not.toHaveBeenCalled();
  await click("添加文件夹");
  expect(await screen.findByRole("alert")).toHaveTextContent(message);
  await act(async () => { await navigate("播放列表"); });
  expect(await button("打开音声漫画")).toBeVisible();
  await navigate("音声漫画");
  expect(await card("远程作品")).toBeVisible();
  expect(source(remoteSource)).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryAllByText(message)).toHaveLength(0);
  expect(pick).toHaveBeenCalledOnce();
});

it("从远程切到本地后重扫、添加同编号版本再移除，只更新本地库", async () => {
  const { invoke, calls, pick } = start({ configured: true, online: true });
  await navigate("音声漫画");
  await card("远程作品");
  expect(screen.getByRole("button", { name: "切换入口" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "管理文件夹" })).toBeNull();
  fireEvent.click(source(localSource));
  const toggle = await screen.findByRole("switch", { name: "在线补全资料" });
  expect(toggle).toBeChecked();
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle).not.toBeChecked());
  await click("添加文件夹");
  await card("自存");
  expect(screen.queryByText("远程作品")).toBeNull();
  expect(screen.queryByRole("button", { name: "更新作品目录" })).toBeNull();
  await rescan();
  await card("海边");
  await rescan();
  await waitFor(() => expect(calls(channels.voiceComicLocalRescan)).toHaveLength(2));
  expect(invoke).toHaveBeenCalledWith(channels.voiceComicLocalRescan, {});
  expect(await card("海边")).toBeVisible();
  const folders = await manage();
  expect(folders.queryByText(remoteSource)).toBeNull();
  expect(folders.queryByRole("button", { name: "切换入口" })).toBeNull();
  await waitFor(() => expect(folders.getByRole("button", { name: "添加文件夹" })).toBeEnabled());
  await click("添加文件夹");
  await waitFor(() => expect(pick).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.getByRole("button", { name: "查看作品 自存" })).toHaveAccessibleDescription(/2 个版本/));
  await manage();
  await click("移除 " + translationFolder);
  expect(screen.getByRole("alertdialog")).toHaveTextContent("原文件夹和文件会保留");
  expect(calls(channels.voiceComicLocalRemove)).toHaveLength(0);
  await click("确认移除");
  await waitFor(() => expect(screen.getByRole("button", { name: "查看作品 自存" })).toHaveAccessibleDescription(/1 个版本/));
  expect(invoke).toHaveBeenCalledWith(channels.voiceComicLocalRemove, { rootId: 2 });
  expect(await card("海边")).toBeVisible();
  fireEvent.click(source(remoteSource));
  expect(await card("远程作品")).toBeVisible();
  expect(screen.queryByText("自存")).toBeNull();
  expect(calls(channels.voiceComicSetup)).toHaveLength(0);
  expect(calls(channels.voiceComicStartScan)).toHaveLength(0);
  expect(calls(channels.voiceComicLocalEnrich)).toHaveLength(0);
});

it.each([false, true])("取消移除或移除另一版本时保留暂停小窗，移除最后一个目录后释放视频，移动端 %s", async mobile => {
  const { invoke, calls } = start({ mobile, enabled: true, roots: 2 });
  await navigate("音声漫画");
  fireEvent.click(await card("自存"));
  const play = await button(/播放日文原版/);
  await act(async () => { fireEvent.click(play); });
  const video = await screen.findByLabelText("正在播放视频") as HTMLVideoElement;
  await waitFor(() => expect(video.paused).toBe(false));
  await act(async () => {
    video.pause();
    fireEvent.pause(video);
  });
  await click("返回");
  await click("返回音声漫画");
  const dock = () => screen.queryByLabelText("正在播放视频缩略图");
  expect(dock()).toBe(video);
  await manage();
  await click("移除 " + originalFolder);
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "取消" }));
  expect(calls(channels.voiceComicLocalRemove)).toHaveLength(0);
  expect(dock()).toBe(video);
  await click("移除 " + translationFolder);
  await click("确认移除");
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.voiceComicLocalList,
    { mode: "selection", sourceId: "local", ids: ["voice-comic:local:work:voice-comic:RJ01234567"] }));
  await card("自存");
  expect(dock()).toBe(video);
  expect(video).toHaveAttribute("src", original.url);
  expect(video.paused).toBe(true);
  await manage();
  await click("移除 " + originalFolder);
  await click("确认移除");
  expect(await localGuide()).toBeVisible();
  await waitFor(() => expect(dock()).toBeNull());
  expect(video).not.toBeInTheDocument();
  expect(video).not.toHaveAttribute("src");
});
