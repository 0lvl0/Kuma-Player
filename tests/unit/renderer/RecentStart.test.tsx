import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import App from "../../../src/renderer/App";
import { serviceAddress } from "../../../src/renderer/components/ServiceAddress";

const root = { id: 13, type: "kikoeru", path: "http://192.168.10.8:12345", name: "NAS",
  workDirectoryDepth: 1, status: "available", workCount: 0 };
const card = { id: "local:1", sourceType: "local", workKind: "folder", title: "夜雨", language: "ja",
  audioCount: 1, imageCount: 0, videoCount: 0, mediaFiles: [], subtitleFiles: [],
  lastPlayedAt: "2026-12-15T00:00:00Z", progress: 0.45 };

function start(overrides: Record<string, (args?: unknown) => unknown> = {}, mobile = false) {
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
  window.dlsitePlayer = { isTauri: true, isMobile: mobile, supportsVoiceComics: true, supportsNasDownload: true,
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
  fireEvent.click(await button("连接音声漫画"));
  fireEvent.change(await screen.findByLabelText("音声漫画服务地址"), {target: {value:"192.168.1.8"}});
  fireEvent.change(screen.getByLabelText("音声漫画访问密钥"), {target: {value:"fixture"}});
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
  fireEvent.click(await button("设置 NAS 下载"));
  fireEvent.click(await button(`使用同一台 NAS · ${host}:8092`));
  expect(screen.getByLabelText("NAS 下载服务地址")).toHaveValue(url);
  expect(screen.getByLabelText("下载服务 API 令牌")).toHaveValue("");
  expect(localStorage.getItem("nasDownload.enabled")).toBe("false");
  fireEvent.change(screen.getByLabelText("下载服务 API 令牌"), { target: { value: "test-only" } });
  fireEvent.click(await button("验证并启用"));
  expect(await screen.findByText(/请检查下载服务对作品目录的写入权限/)).toBeVisible();
  expect(localStorage.getItem("nasDownload.enabled")).toBe("true");
  expect(invoke).toHaveBeenCalledWith(channels.nasDownloadConfigure, { serviceUrl: url, token: "test-only" });
  expect(invoke).not.toHaveBeenCalledWith(channels.nasDownloadStatus);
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
