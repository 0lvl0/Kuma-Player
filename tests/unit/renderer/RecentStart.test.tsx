import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import App from "../../../src/renderer/App";
import { serviceAddress } from "../../../src/renderer/components/ServiceAddress";
import { useRecentPlayback } from "../../../src/renderer/hooks/useRecentPlayback";

const root = { id: 13, type: "kikoeru", path: "http://192.168.10.8:12345", name: "NAS",
  workDirectoryDepth: 1, status: "available", workCount: 0 };
const card = { id: "local:1", sourceType: "local", workKind: "folder", title: "夜雨", language: "ja",
  audioCount: 1, imageCount: 0, videoCount: 0, mediaFiles: [], subtitleFiles: [],
  lastPlayedAt: "2026-12-15T00:00:00Z", progress: 0.45 };

function start(overrides: Record<string, (args?: unknown) => unknown> = {}, mobile = false, supportsNasDownload = true) {
  const invoke = vi.fn(async (channel: string, input?: unknown) => {
    if (overrides[channel]) return overrides[channel](input);
    switch (channel) {
      case channels.kikoeruAccounts: case channels.collectionList: case channels.favoriteList:
      case channels.libraryListWorks: case channels.libraryListRoots: case channels.nasDownloadJobs:
      case channels.voiceComicRecentWorks: return [];
      case channels.voiceComicGetConnection: return { configured: false, needsSetup: true, serviceUrl: "" };
      case channels.voiceComicGetConfig: return { configured: true, sourceId: "sample" };
      case channels.voiceComicListWorks: return { items: [], totalCount: 0, nextCursor: null };
      case channels.nasDownloadConfig: return { serviceUrl: "", hasToken: false };
      case channels.kikoeruListWorks: return { items: [], totalCount: 0, currentPage: 1, totalPages: 1, pageSize: 40 };
      case channels.kikoeruConnect: return { root: { ...root, path: "https://api.asmr-200.com" } };
      default: return null;
    }
  });
  window.dlsitePlayer = { isTauri: true, isMobile: mobile, supportsVoiceComics: true, supportsNasDownload,
    invoke: invoke as Window["dlsitePlayer"]["invoke"], on: () => () => {} };
  render(<App />);
  return invoke;
}
const button = (name: string) => screen.findByRole("button", { name });

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});
afterEach(() => { localStorage.clear(); vi.restoreAllMocks(); });

const checkbox = (title: string) => screen.getByRole("checkbox", { name: "选择作品 " + title });

it.each([false, true])("批量移除后重启仍生效，自建列表保留全部作品，移动端 %s", async mobile => {
  const works = [card, { ...card, title: "海风", id: "local:2", lastPlayedAt: null },
    { ...card, title: "晚霞", id: "kikoeru:root-13:18", sourceType: "kikoeru" }];
  const overrides = {
    [channels.libraryListWorks]: () => structuredClone(works),
    [channels.collectionList]: () => [{ id: 1, name: "睡前", workIds: works.map(row => row.id) }],
  };
  start(overrides, mobile);
  const manage = await button("管理");
  const toolbar = screen.getByRole("searchbox").closest(".library-header-toolbar");
  expect(toolbar).toContainElement(manage);
  fireEvent.click(manage);
  expect(toolbar).toContainElement(await button("取消"));
  expect(toolbar).toContainElement(await button("移除"));
  expect(await button("移除")).toBeDisabled();
  expect(screen.queryByRole("button", { name: /加入我喜欢的|管理列表|打开作品/ })).toBeNull();
  fireEvent.click(checkbox("海风"));
  fireEvent.click(checkbox("海风"));
  expect(checkbox("海风")).not.toBeChecked();
  fireEvent.click(screen.getByText("晚霞"));
  fireEvent.click(checkbox("海风"));
  expect(screen.getByText("已选 2 部")).toBeVisible();
  fireEvent.click(await button("移除"));
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(await button("打开作品 夜雨")).toHaveAccessibleDescription("播放进度 45%");
  cleanup();

  start(overrides, mobile);
  await button("打开作品 夜雨");
  expect(screen.queryByText("海风")).toBeNull();
  expect(screen.queryByText("晚霞")).toBeNull();
  if (mobile) fireEvent.click(await button("Kuma 播放列表"));
  fireEvent.click(await screen.findByRole("button", { name: /^睡前/ }));
  for (const work of works) expect(await button("打开作品 " + work.title)).toBeVisible();
});

it("取消或改变搜索范围会取消勾选，移除漫画后刷新和搜索都不会再显示", async () => {
  const comic = { ...card, id: "voice-comic:test:1", title: "夜空", sourceType: "manual", videoCount: 1, audioCount: 0,
    mediaFiles: [{ id: "one", type: "video", path: "one", url: "one", relativePath: "夜空.mp4" }] };
  start({
    [channels.libraryListWorks]: () => [card],
    [channels.settingsGet]: key => key === "voiceComic.enabled",
    [channels.voiceComicRecentWorks]: () => [comic],
  });
  await button("打开作品 夜空");
  fireEvent.click(await button("管理"));
  fireEvent.click(checkbox("夜空"));
  fireEvent.keyDown(checkbox("夜空"), { key: "Escape" });
  fireEvent.click(await button("管理"));
  expect(checkbox("夜空")).not.toBeChecked();
  fireEvent.click(checkbox("夜雨"));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "夜空" } });
  expect(await button("移除")).toBeDisabled();
  fireEvent.click(checkbox("夜空"));
  fireEvent.click(await button("移除"));
  await act(async () => { fireEvent.click(await button("最近播放")); });
  expect(screen.getByText("没有匹配的作品。")).toBeVisible();
  fireEvent.click(await button("清除筛选"));
  expect(await button("打开作品 夜雨")).toBeVisible();
  expect(screen.queryByText("夜空")).toBeNull();
});

it("保存失败时保留选中项，重试移除最后一部后退出管理", async () => {
  start({ [channels.libraryListWorks]: () => [card] });
  fireEvent.click(await button("管理"));
  fireEvent.click(checkbox("夜雨"));
  vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => { throw new Error("storage full"); });
  fireEvent.click(await button("移除"));
  expect(await screen.findByText(/未能保存最近播放/)).toBeVisible();
  expect(checkbox("夜雨")).toBeChecked();
  fireEvent.click(await button("移除"));
  expect(screen.queryByText(/未能保存最近播放/)).toBeNull();
  expect(screen.queryByRole("button", { name: "管理" })).toBeNull();
  expect(screen.getByText(/暂无最近播放/)).toBeVisible();
});

it("当前播放写入进度不撤销移除，重新播放或切换音轨才恢复对应的作品", () => {
  const local = { ...card, sourceType: "local" as const, workKind: "folder" as const,
    creator: null, rjCode: null, externalId: null, coverPath: null, hasSubtitles: false, metadataJson: null };
  const other = { ...local, id: "local:2" };
  const initialProps: { id?: string; track: string } = { id: local.id, track: "1" };
  const { result, rerender } = renderHook(({ id, track }) =>
    useRecentPlayback([{ ...local, lastPlayedAt: new Date().toISOString() }, other], true, id, track, vi.fn()),
  { initialProps });
  act(() => result.current.manager!.remove(new Set([local.id, other.id])));
  rerender({ id: local.id, track: "1" });
  expect(result.current.works).toEqual([]);
  rerender({ id: local.id, track: "2" });
  expect(result.current.works.map(work => work.id)).toEqual([local.id]);
  act(() => result.current.manager!.remove(new Set([local.id])));
  rerender({ track: "2" });
  expect(result.current.works).toEqual([]);
  rerender({ id: local.id, track: "2" });
  expect(result.current.works.map(work => work.id)).toEqual([local.id]);
});

it.each([false, true])("播放记录读取失败可原地重试，成功后不再显示旧错误，移动端 %s", async mobile => {
  let complete!: (items: unknown[]) => void;
  const read = vi.fn().mockRejectedValueOnce(new Error("记录暂不可用"))
    .mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  start({ [channels.libraryListWorks]: read }, mobile);
  expect(await screen.findByText("记录暂不可用")).toBeVisible();
  expect(screen.queryByText("从哪里开始听？")).toBeNull();
  fireEvent.click(await button("重新读取"));
  expect(screen.queryByText("记录暂不可用")).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
  await act(async () => complete([card]));
  expect(await button("打开作品 夜雨")).toBeVisible();
  expect(screen.queryByText(/读取最近播放失败|记录暂不可用/)).toBeNull();
  fireEvent.click(await button("Kikoeru"));
  expect(screen.queryByText(/读取最近播放失败|记录暂不可用/)).toBeNull();
});

it("刷新失败保留已有记录，再次读取成功只消除播放记录错误", async () => {
  const read = vi.fn().mockResolvedValueOnce([card]).mockRejectedValueOnce(new Error("刷新中断")).mockResolvedValue([card]);
  start({ [channels.libraryListWorks]: read });
  await button("打开作品 夜雨");
  fireEvent.click(await button("最近播放"));
  expect(await screen.findByText(/最近播放刷新失败.*刷新中断/)).toBeVisible();
  expect(await button("打开作品 夜雨")).toBeVisible();
  fireEvent.click(await button("最近播放"));
  await waitFor(() => expect(screen.queryByText(/刷新中断/)).toBeNull());
  expect(read).toHaveBeenCalledTimes(3);
});

it("手机首次使用时优先显示在线播放，开启本机后才提供导入", async () => {
  start({}, true);
  expect(await button("浏览 ASMR.ONE")).toBeVisible();
  expect(screen.queryByRole("button", { name: "导入文件" })).toBeNull();
  fireEvent.click(await button("设置"));
  const localSwitch = screen.getByRole("switch", { name: "在底栏显示「本机」" });
  expect(localSwitch).toHaveAccessibleDescription("导入或浏览本地音声时开启。");
  fireEvent.click(localSwitch);
  fireEvent.click(await button("最近播放"));
  expect(await button("导入文件")).toBeVisible();
});

it("手机隐藏本机后仍显示已有文件的播放记录，删除当前列表后回到最近播放", async () => {
  const list = { id: 1, name: "睡前听", workIds: [] };
  const getLists = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([list]);
  const invoke = start({
    [channels.libraryListWorks]: () => [card],
    [channels.collectionList]: getLists,
    [channels.collectionCreate]: () => list,
    [channels.collectionDelete]: () => ({ ok: true }),
  }, true);
  expect(await button("打开作品 夜雨")).toBeVisible();
  fireEvent.click(await button("Kuma 播放列表"));
  fireEvent.change(screen.getByLabelText("新列表名称"), { target: { value: " 睡前听 " } });
  fireEvent.click(await button("新建列表"));
  await screen.findByRole("heading", { name: list.name });
  expect(invoke).toHaveBeenCalledWith(channels.collectionCreate, { name: list.name });
  fireEvent.click(await button("管理列表"));
  fireEvent.click(await button("删除列表"));
  fireEvent.click(await button("确认删除"));
  expect(await screen.findByRole("heading", { name: "最近播放" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "本机" })).toBeNull();
  expect(await button("打开作品 夜雨")).toBeVisible();
});

it("读取历史时不闪现引导，迟到的启动结果不会覆盖手动刷新，搜索无结果时仍显示清除筛选", async () => {
  let finish!: (works: unknown[]) => void;
  const initial = new Promise<unknown[]>(resolve => { finish = resolve; });
  const list = vi.fn().mockReturnValueOnce(initial).mockResolvedValue([card]);
  start({ [channels.libraryListWorks]: list });
  expect(screen.getByText("正在读取播放记录…")).toBeVisible();
  fireEvent.click(await button("最近播放"));
  await button("打开作品 夜雨");
  await act(async () => finish([]));
  expect(screen.queryByRole("region", { name: "快速开始" })).toBeNull();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "无匹配" } });
  fireEvent.click(await button("清除筛选"));
  expect(await button("打开作品 夜雨")).toBeVisible();
});

it.each([
  { mobile: false, supported: true, enabled: true },
  { mobile: true, supported: true, enabled: true },
  { mobile: false, supported: true, enabled: false },
  { mobile: false, supported: false, enabled: true },
])("启动时只为已启用的下载恢复一次本地配置，读取失败不影响首页 %o", async ({ mobile, supported, enabled }) => {
  localStorage.setItem("nasDownload.enabled", String(enabled));
  const invoke = start({ [channels.nasDownloadConfig]: () => { throw new Error("凭据暂不可用"); } }, mobile, supported);
  await button("浏览 ASMR.ONE");
  expect(invoke.mock.calls.filter(([channel]) => channel.startsWith("nasDownload:")))
    .toEqual(enabled && supported ? [[channels.nasDownloadConfig, { resume: true }]] : []);
  expect(screen.queryByText(/凭据暂不可用/)).toBeNull();
});

it("初次启动不连接服务，点击在线浏览后仅连接一次", async () => {
  const invoke = start();
  const online = await button("浏览 ASMR.ONE");
  expect(invoke.mock.calls.some(([name]) => /^(nasDownload:|voiceComic:|kikoeru:connect)/.test(name))).toBe(false);
  fireEvent.click(online);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruConnect, {serverUrl:"https://api.asmr-200.com"}));
  expect(invoke.mock.calls.filter(([name]) => name === channels.kikoeruConnect)).toHaveLength(1);
  expect(await button("ASMR.ONE")).toHaveAttribute("aria-current", "page");
});

it("漫画验证失败后保持关闭，成功后直接打开资料库且不替用户发起扫描", async () => {
  const setup = vi.fn().mockResolvedValueOnce({ error: "访问密钥错误" })
    .mockResolvedValue({ connection: { configured: true, serviceUrl: "http://192.168.1.8:8080" } });
  const invoke = start({ [channels.voiceComicSetup]: setup });
  fireEvent.click(await button("连接远程音声漫画"));
  fireEvent.change(await screen.findByLabelText("远程音声漫画服务地址"), {target: {value:"192.168.1.8"}});
  fireEvent.change(screen.getByLabelText("远程音声漫画访问密钥"), {target: {value:"fixture"}});
  fireEvent.click(await button("验证并启用"));
  expect(await screen.findByText("访问密钥错误")).toBeVisible();
  expect(invoke).toHaveBeenCalledWith(channels.voiceComicGetConnection, {firstSetup:true});
  expect(setup).toHaveBeenCalledWith({firstSetup:true, serviceUrl:"http://192.168.1.8:8080", token:"fixture"});
  expect(invoke.mock.calls.some(([name]) => name === channels.settingsUpdate)).toBe(false);
  fireEvent.click(await button("验证并启用"));
  await screen.findByRole("heading", { name: "音声漫画资料库暂无作品" });
  expect(invoke).toHaveBeenCalledWith(channels.settingsUpdate, { key:"voiceComic.enabled", value:true });
  expect(invoke).not.toHaveBeenCalledWith(channels.voiceComicStartScan);
});

it.each(["192.168.10.8", "[fd00::8]"])("只复用已选 Kikoeru 的局域网 IP %s，下载服务验证后才启用并提示目录权限", async host => {
  localStorage.setItem("nasDownload.enabled", "false");
  const url = `http://${host}:8092`;
  const invoke = start({
    [channels.libraryListRoots]: () => [{ ...root, path: `http://${host}:12345` }],
    [channels.nasDownloadConfigure]: () => ({ serviceUrl: url, hasToken: true,
      status: { libraryWritable: false, freeBytes: 1024, sourceOnline: true, kikoeruOnline: true } }),
  });
  fireEvent.click(await button("设置自建库下载"));
  expect(await screen.findByRole("radio", { name: "Kikoeru 原生下载" })).toBeChecked();
  fireEvent.click(screen.getByRole("radio", { name: "独立下载服务" }));
  fireEvent.click(await button(`使用同一台主机 · ${host}:8092`));
  expect(screen.getByLabelText("下载服务地址")).toHaveValue(url);
  expect(screen.getByLabelText("下载服务 API 令牌")).toHaveValue("");
  expect(localStorage.getItem("nasDownload.enabled")).toBe("false");
  fireEvent.change(screen.getByLabelText("下载服务 API 令牌"), { target: { value: "test-only" } });
  fireEvent.click(await button("验证并启用"));
  expect(await screen.findByText(/请检查下载服务对作品目录的写入权限/)).toBeVisible();
  expect(localStorage.getItem("nasDownload.enabled")).toBe("true");
  expect(invoke).toHaveBeenCalledWith(channels.nasDownloadConfigure, { serviceUrl: url, token: "test-only" });
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadStatus);
});

it.each([false, true])("快速设置沿用当前 Kikoeru 连接，验证所选根目录后再启用原生下载，移动端 %s", async mobile => {
  localStorage.setItem("nasDownload.enabled", "false");
  const target = { mode: "native", kikoeruRootId: root.id, rootFolderName: "新音声" };
  const invoke = start({
    [channels.libraryListRoots]: () => [root],
    [channels.nasDownloadNativeTargets]: () => ({ serverUrl: root.path, libraries: ["收藏", target.rootFolderName], watcherEnabled: false }),
    [channels.nasDownloadConfigure]: () => ({ ...target, serviceUrl: root.path, hasToken: false, watcherEnabled: false,
      independentServiceUrl: "", independentHasToken: false,
      status: { native: true, version: "Kikoeru", watcherEnabled: false, kikoeruOnline: true, message: null } }),
  }, mobile);
  fireEvent.click(await button("设置自建库下载"));
  fireEvent.click(await button("读取可用目录"));
  expect(invoke).toHaveBeenCalledWith(channels.nasDownloadNativeTargets, { kikoeruRootId: root.id });
  const directory = await screen.findByRole("combobox", { name: "作品根目录" });
  expect(await button("验证并启用")).toBeDisabled();
  fireEvent.change(directory, { target: { value: target.rootFolderName } });
  expect(localStorage.getItem("nasDownload.enabled")).toBe("false");
  fireEvent.click(await button("验证并启用"));
  expect(await screen.findByRole("heading", { name: "自建库下载任务" })).toBeVisible();
  expect(localStorage.getItem("nasDownload.enabled")).toBe("true");
  expect(invoke).toHaveBeenCalledWith(channels.nasDownloadConfigure, target);
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadStatus);
  expect(screen.getByLabelText("下载服务状态")).toHaveTextContent("目录监控未开启");
  expect(screen.getByLabelText("下载服务状态")).not.toHaveTextContent(/独立代理|剩余空间|不可访问|不可写入/);
});

it("IPv6 ULA 使用与局域网 IPv4 相同的补全规则，只给漫画和下载服务补默认端口", () => {
  expect(serviceAddress("[fc00::1]", "Kikoeru")).toBe("http://[fc00::1]");
  expect(serviceAddress("[fd00::2]:41695/k", "Kikoeru")).toBe("http://[fd00::2]:41695/k");
  expect(serviceAddress("[FDFF:0:0:0:0:0:0:1]/", "NAS")).toBe("http://[fdff::1]:8092");
  expect(serviceAddress("[fc00::1]", "音声漫画")).toBe("http://[fc00::1]:8080");
  expect(serviceAddress("[fd00::1]:443/api", "NAS")).toBe("https://[fd00::1]:443/api");
  expect(serviceAddress("[fd00::1]/proxy", "音声漫画")).toBe("http://[fd00::1]/proxy");
  expect(serviceAddress("https://[fd00::1]:8443", "NAS")).toBe("https://[fd00::1]:8443");
  expect(serviceAddress("[fd00::1]", "ASMR.ONE")).toBe("https://[fd00::1]");
  for (const host of ["[fbff::1]", "[fe00::1]", "[fe80::1]", "[fd::1]", "[::ffff:192.168.1.2]", "fc00.example.org"]) {
    expect(serviceAddress(host, "NAS")).toBe("https://" + host);
  }
});

it("按主机补全协议，保留端口、代理路径和手动填写的协议", () => {
  expect(serviceAddress("192.168.2.3:41810", "音声漫画")).toBe("http://192.168.2.3:41810");
  expect(serviceAddress("192.168.2.3", "NAS")).toBe("http://192.168.2.3:8092");
  expect(serviceAddress("192.168.2.3/", "NAS")).toBe("http://192.168.2.3:8092");
  expect(serviceAddress("192.168.2.3/", "音声漫画")).toBe("http://192.168.2.3:8080");
  expect(serviceAddress("192.168.2.3/comic", "音声漫画")).toBe("http://192.168.2.3/comic");
  expect(serviceAddress("http://192.168.2.3/", "NAS")).toBe("http://192.168.2.3/");
  expect(serviceAddress("192.168.2.3:443/comic", "音声漫画")).toBe("https://192.168.2.3:443/comic");
  expect(serviceAddress("100.64.0.2:8888/k", "Kikoeru")).toBe("http://100.64.0.2:8888/k");
  expect(serviceAddress("[::1]:8888", "Kikoeru")).toBe("http://[::1]:8888");
  expect(serviceAddress("203.0.113.40", "NAS")).toBe("https://203.0.113.40");
  expect(serviceAddress("[2001:db8::1]:8443/media", "NAS")).toBe("https://[2001:db8::1]:8443/media");
  expect(serviceAddress(" nas.example.org:8443/media ", "NAS")).toBe("https://nas.example.org:8443/media");
  expect(serviceAddress("nas.local:8888", "Kikoeru")).toBe("https://nas.local:8888");
  expect(serviceAddress("nas.example.org:8443/音乐%20库", "Kikoeru")).toBe("https://nas.example.org:8443/音乐%20库");
  expect(serviceAddress("192.168.2.3:8888/音乐 库", "Kikoeru")).toBe("http://192.168.2.3:8888/音乐%20库");
  expect(serviceAddress("asmr.one", "ASMR.ONE")).toBe("https://asmr.one");
  expect(serviceAddress("https://nas.example.org/media", "NAS")).toBe("https://nas.example.org/media");
  for (const input of ["", "http://nas.example.org:80", "https://192.168.1.9", "smb://nas/share", "10.9.0.256",
    "10.1.1.1?x=y", "user:secret@server.example", "localhost:99999", "10.1", "/path", "not a host"]) {
    expect(serviceAddress(input, "NAS")).toBe(input);
  }
});
