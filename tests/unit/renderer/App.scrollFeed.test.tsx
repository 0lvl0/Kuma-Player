import { onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "../../../src/renderer/App";
import { openPlaylist } from "./openLibrarySection";
import { openOnlineLibrary } from "./openOnlineLibrary";
import { channels } from "../../../src/main/ipc/channels";
import type { LibraryWorkSummary } from "../../../src/shared/types";
import { readPageSize, savePageSize } from "../../../src/renderer/hooks/useLibraryPageSize";

const works = Array.from({ length: 65 }, (_, i) => {
  const n = i + 1;
  const id = "voice-comic:test:media:" + n;
  return {
    id: "voice-comic:test:work:" + n, sourceType: "manual", title: "漫画作品" + n,
    rjCode: null, creator: n === 65 ? "远方社团" : "测试社团", rootPaths: [],
    mediaFiles: [{ type: "video", id, path: id, relativePath: n + ".mp4", url: "http://127.0.0.1/" + n }],
    metadataJson: { genres: [n === 65 ? "隐藏标签" : "日常"], voiceComicEditions: { [id]: n === 65 ? "translated" : "original" } },
  };
});
const roots = ["http://library.test", "https://api.asmr-200.com"].map((path, index) => ({
  id: index + 1, type: "kikoeru", path, name: "server", workDirectoryDepth: 1, status: "available", workCount: 100,
}));
type Request = { mode?: string; cursor?: string; limit?: number; ids?: string[]; pageSize?: number; rootId?: number };

function install({enabled = true, failOnce = false, collected = false, asmrFailure = false, indexFailure = false, expireOnOpen = 0, mobile = false} = {}) {
  const calls: Request[] = [];
  const remote: Request[] = [];
  const locked: LibraryWorkSummary = {
    id: `kikoeru:root-${expireOnOpen}:100001`, sourceType: "kikoeru", externalId: "RJ01000001", title: "上次可读的作品",
    language: "ja", creator: null, coverPath: null, workKind: "folder", rjCode: "RJ01000001", progress: 0,
    audioCount: 1, videoCount: 0, imageCount: 0, mediaFiles: [], subtitleFiles: [], hasSubtitles: false,
    rootPaths: expireOnOpen ? [roots[expireOnOpen - 1].path] : [], metadataJson: { kikoeruWorkId: "100001" },
  };
  window.dlsitePlayer = {
    isTauri: true, supportsVoiceComics: true, isMobile: mobile,
    invoke: vi.fn(async (channel: string, raw: unknown) => {
      const args = raw as Request;
      switch (channel) {
        case channels.settingsGet: return raw === "voiceComic.enabled" && enabled;
        case channels.libraryListRoots: return roots;
        case channels.libraryListWorks: case channels.kikoeruAccounts: case channels.favoriteList: return [];
        case channels.collectionList: return collected ? [{id: 5, name: "未浏览收藏", workIds: [works[64].id]}] : [];
        case channels.kikoeruListWorks:
          remote.push(args);
          if (asmrFailure && args.rootId === 2) throw new Error("KIKOERU_ERROR:offline:HTTP 522");
          if (args.rootId === expireOnOpen) {
            return { currentPage: 1, totalPages: 1, totalCount: 1, pageSize: args.pageSize, items: [locked] };
          }
          return { currentPage: 1, totalPages: 1, totalCount: 0, pageSize: args.pageSize, items: [] };
        case channels.kikoeruGetWork: return args.rootId === expireOnOpen ? locked : null;
        case channels.kikoeruGetTracks:
          if (args.rootId === expireOnOpen) throw new Error("KIKOERU_ERROR:auth_required:需要登录");
          return null;
        case channels.voiceComicGetConfig: return {configured: true, sourceId: "test"};
        case channels.voiceComicRecentWorks: return [];
        case channels.voiceComicListWorks: {
          calls.push(args);
          if (args.mode === "index") {
            if (indexFailure) throw new Error("offline");
            return works;
          }
          if (args.mode === "selection") return args.ids!.map(id => works.find(w => w.id === id));
          if (args.mode !== "page") throw new Error("unexpected full read");
          if (args.cursor && failOnce) { failOnce = false; throw new Error("offline"); }
          const start = Number(args.cursor);
          const end = start + args.limit!;
          return { items: works.slice(start, end), nextCursor: end < works.length ? String(end) : null, totalCount: works.length };
        }
        default: return null;
      }
    }) as Window["dlsitePlayer"]["invoke"],
    on: () => () => {},
  };
  render(<App />);
  return {calls, remote};
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); });

async function showComics() {
  fireEvent.click(await screen.findByRole("button", {name:"音声漫画"}));
  await screen.findByText("漫画作品1");
  return document.querySelector<HTMLElement>(".voice-comic-library")!;
}

function bottom(el: HTMLElement) {
  Object.defineProperties(el, {
    clientHeight: {value: 400, configurable: true},
    scrollHeight: {value: 1500, configurable: true},
  });
  el.scrollTop = 1100;
  fireEvent.scroll(el);
  fireEvent.scroll(el);
  el.scrollTop = 0;
}

it("starts all configured catalogs independently, using 40 as the default and one shared preference", async () => {
  const {calls, remote} = install();
  await waitFor(() => expect(remote).toHaveLength(2));
  expect(remote.map(s => s.rootId).sort()).toEqual([1, 2]);
  expect(remote.map(s => s.pageSize)).toEqual([40, 40]);
  // Comic settings and the two audio catalogs resolve independently.
  // The first comic batch must start without a click on its navigation item.
  await waitFor(() => expect(calls).toEqual([{mode:"page", sourceId:"test", limit:40, cursor:null}]));
  expect(document.querySelector(".voice-comic-library")).toBeNull();
  await showComics();
  expect(document.querySelectorAll(".voice-comic-work")).toHaveLength(40);
  expect(document.querySelector(".voice-comic-card[title], .voice-comic-cover [title]")).toBeNull();
  expect(screen.getByRole("button", {name:"查看作品 漫画作品1"})).toHaveAttribute("aria-description");
  expect(screen.queryByRole("navigation", {name:"作品分页"})).toBeNull();
  fireEvent.click(screen.getByRole("button", {name:"偏好设置"}));
  const select = await screen.findByRole("combobox", {name: "每页作品数"});
  expect(select).toHaveValue("40");
  expect(Array.from(select.querySelectorAll("option"), option => Number(option.value))).toEqual([12, 20, 40, 60]);
  fireEvent.change(select, {target: {value: "12"}});
  await waitFor(() => expect(remote.filter(r => r.pageSize === 12)).toHaveLength(2));
  expect(calls.at(-1)).toMatchObject({mode: "page", limit:12, cursor:null});
  expect(localStorage.getItem("library.pageSize")).toBe("12");
  await showComics();
  expect(document.querySelectorAll(".voice-comic-work")).toHaveLength(12);
});

it("uses 40 for the retired Build 8 preference of 30 across every remote source", async () => {
  localStorage.setItem("library.pageSize", "30");
  const {calls, remote} = install();
  await showComics();
  expect(remote.map(s => s.pageSize)).toEqual([40, 40]);
  expect(calls).toEqual([{mode:"page", sourceId:"test", limit:40, cursor:null}]);
  fireEvent.click(screen.getByRole("button", {name:"偏好设置"}));
  expect(await screen.findByRole("combobox", {name:"每页作品数"})).toHaveValue("40");
});

it("uses 40 by default and accepts all four page sizes", () => {
  vi.stubGlobal("dlsitePlayer", { isTauri: true });
  try {
    expect(readPageSize()).toBe(40);
    for (const value of [12, 20, 40, 60]) {
      localStorage.setItem("library.pageSize", String(value));
      expect(readPageSize()).toBe(value);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it("appends exactly once per cursor, retaining earlier cards through errors and stopping at the end", async () => {
  const {calls} = install({failOnce:true});
  const list = await showComics();
  bottom(list);
  const retry = await screen.findByRole("button", {name:"重新加载"});
  expect(document.querySelectorAll(".voice-comic-work")).toHaveLength(40);
  fireEvent.click(retry);
  await screen.findByText("漫画作品65");
  expect(screen.getByText("漫画作品1")).toBeVisible();
  expect(document.querySelectorAll(".voice-comic-work")).toHaveLength(65);
  await screen.findByText("已显示全部作品");
  bottom(list);
  expect(calls.map(c => c.cursor)).toEqual([null, "40", "40"]);
});

it("searches unseen works and tags without consuming the normal cursor", async () => {
  const {calls} = install();
  const list = await showComics();
  const input = screen.getByLabelText("搜索音声漫画");
  expect(screen.queryByText("漫画作品65")).toBeNull();
  fireEvent.change(input, {target:{value:"远方社团"}});
  await screen.findByText("漫画作品65");
  expect(document.querySelectorAll(".voice-comic-work")).toHaveLength(1);
  fireEvent.change(input, {target:{value:"不存在"}});
  await screen.findByText("没有找到匹配的作品");
  fireEvent.click(screen.getByText("清除筛选"));
  await screen.findByText("漫画作品1");
  fireEvent.click(screen.getByRole("button", {name:"标签"}));
  fireEvent.click(await screen.findByRole("button", {name:"筛选 隐藏标签"}));
  await screen.findByText("漫画作品65");
  fireEvent.click(screen.getByRole("button", {name:"清除标签筛选 隐藏标签"}));
  await screen.findByText("漫画作品1");
  bottom(list);
  await screen.findByText("漫画作品60");
  expect(calls.filter(r => r.mode === "index")).toHaveLength(1);
  expect(calls.filter(r => r.mode === "page").map(r => r.cursor)).toEqual([null,"40"]);
});

it.each([false, true])("只恢复当前页最后一次筛选，已有索引时离线也能换条件（移动端 %s）", async mobile => {
  const { calls } = install({ mobile });
  const tab = { name: "音声漫画" };
  fireEvent.click(await screen.findByRole("button", tab));
  await screen.findByText("漫画作品1");
  try {
    fireEvent(window, new Event("offline"));
    fireEvent.click(screen.getByRole("button", { name: "日文原版" }));
    fireEvent.click(screen.getByRole("button", { name: "汉化版" }));
    expect(screen.getByText("等待联网")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "播放列表" }));
    await act(async () => { fireEvent(window, new Event("online")); });
    expect(calls.map(row => row.mode)).toEqual(["page"]);
    fireEvent.click(screen.getByRole("button", tab));
    await screen.findByText("漫画作品65");
    expect(screen.queryByText("漫画作品1")).toBeNull();
    expect(calls.map(row => row.mode)).toEqual(["page", "index", "selection"]);
    expect(calls[2].ids).toEqual([works[64].id]);
    fireEvent(window, new Event("offline"));
    fireEvent.click(screen.getByRole("button", { name: "日文原版" }));
    await screen.findByText("漫画作品1");
    expect(screen.queryByText("等待联网")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "汉化版" }));
    expect(screen.getByText("漫画作品65")).toBeVisible();
    expect(calls.map(row => row.mode)).toEqual(["page", "index", "selection", "selection"]);
  } finally {
    act(() => onlineManager.setOnline(true));
  }
});

it.each([12, 20, 40, 60])("keeps saved page size %i and skips a disabled comic source", async size => {
  savePageSize(String(size));
  const {calls,remote} = install({enabled:false});
  await waitFor(() => expect(remote.map(r => r.pageSize)).toEqual([size, size]));
  expect(calls).toEqual([]);
});

it("resolves a collection member outside the first batch", async () => {
  const {calls} = install({collected:true});
  openPlaylist("自建列表");
  fireEvent.click(await screen.findByRole("button", {name:"未浏览收藏"}));
  await screen.findByText("漫画作品65");
  expect(calls.some(r => r.mode === "selection" && r.ids?.includes(works[64].id))).toBe(true);
});

it("does not mark an offline comic collection as successfully refreshed", async () => {
  install({collected:true, indexFailure:true});
  openPlaylist("自建列表");
  fireEvent.click(await screen.findByRole("button", {name:"未浏览收藏"}));
  await screen.findByText(/漫画暂时无法读取/);
  fireEvent.click(screen.getByRole("button", {name:"刷新"}));
  await screen.findByText("列表未能完整刷新，请稍后重试。");
  expect(screen.queryByText("列表已刷新。")).toBeNull();
});

it("keeps a failed catalog request distinct from the ASMR latency measurement", async () => {
  const {remote} = install({asmrFailure:true});
  await waitFor(() => expect(remote).toHaveLength(2));
  fireEvent.click(screen.getByRole("button", {name:"偏好设置"}));
  fireEvent.click(await screen.findByRole("button", {name:"账号与节点"}));
  await screen.findByText(/测速可能命中缓存/);
  await screen.findByText(/当前节点最近一次作品列表超时（HTTP 522）/);
});

it.each([[1, "Kikoeru"], [2, "ASMR.ONE"]] as const)("来源 %i 打开详情时失去授权，收起旧详情并停止后台重读", async (expireOnOpen, name) => {
  const { remote } = install({ expireOnOpen });
  openOnlineLibrary(name);
  fireEvent.click(await screen.findByRole("button", { name: "选择作品 上次可读的作品" }));
  const login = await screen.findByRole("button", { name: "重新登录" });
  expect(screen.queryByText("上次可读的作品")).toBeNull();
  expect(screen.queryByRole("region", { name: "作品详情" })).toBeNull();
  fireEvent.click(login);
  if (name === "ASMR.ONE") await screen.findByLabelText("ASMR.ONE 服务器地址");
  else await screen.findByRole("button", { name: "编辑Kikoeru 服务器" });
  openOnlineLibrary(name);
  expect(await screen.findByRole("button", { name: "重新登录" })).toBeVisible();
  expect(remote.filter(args => args.rootId === expireOnOpen)).toHaveLength(1);
});
