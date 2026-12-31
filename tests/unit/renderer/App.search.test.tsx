import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../../../src/renderer/App";
import { channels } from "../../../src/main/ipc/channels";
import type { LibraryWorkSummary } from "../../../src/shared/types";

const works: LibraryWorkSummary[] = ["A 海风", "B RJ123456", "C 星夜", "D 微雨"].map((title, i) => ({
  id: "local:" + i, title, sourceType: "local", externalId: null, rjCode: i === 2 ? "RJ123456" : null,
  workKind: "folder", language: "ja", creator: "蓝屋", coverPath: null, rootPaths: ["/music/" + i],
  audioCount: 1, imageCount: 0, videoCount: 0, hasSubtitles: true, progress: 0,
  lastPlayedAt: "2026-10-0" + (4 - i) + "T00:00:00Z", subtitleFiles: [], filesDeferred: i !== 3,
  mediaFiles: i === 3 ? [{ type: "audio", relativePath: "MP3/海风.mp3", path: "/track", url: "file:///track" }] : [],
  metadataJson: { voiceActors: [{ name: "小白" }], genres: [i === 1 ? "旅行" : "助眠"] },
}));

function mount(mobile: boolean, search: (terms: string[]) => unknown, withFolders = false) {
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const ids = works.map(work => work.id);
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    if (withFolders && channel === channels.libraryListRoots) {
      return ["A", "B"].map((name, i) => ({
        id: i + 1, name, path: "/" + name, type: "local", workDirectoryDepth: 1, status: "available", workCount: 2,
      }));
    }
    if (withFolders && channel === channels.libraryListWorks) {
      return works.map((work, i) => ({ ...work, rootPaths: [(i < 2 ? "/A/" : "/B/") + i], filesDeferred: false }));
    }
    if (channel === channels.libraryListWorks) return works;
    if (channel === channels.librarySearchMedia) return search((payload as { terms: string[] }).terms);
    if (channel === channels.favoriteList) return ids.slice(0, 3).map(id => ({ id, remote: null }));
    if (channel === channels.collectionList) return [{ id: 3, name: "睡前", workIds: ids.slice(1) }];
    if (channel === channels.settingsGet) return null;
    return [];
  });
  vi.stubGlobal("dlsitePlayer", {
    invoke, on: () => () => {}, isTauri: true, isMobile: mobile, platform: mobile ? "ios" : "darwin",
  });
  localStorage.setItem("mobile.showLocalLibrary", "true");
  render(<App />);
  return invoke;
}

const searchFor = (value: string) => fireEvent.change(screen.getByRole("searchbox", { name: "搜索作品" }), { target: { value } });
const titles = () => screen.queryAllByRole("button", { name: /^打开作品 / }).map(el => el.getAttribute("aria-label")!.slice(5));
const button = (name: string | RegExp) => screen.getByRole("button", { name });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe.each([false, true])("跨字段搜索，移动端 %s", mobile => {
  it("输入拼音时保留原列表，选中候选字后才检索", async () => {
    const invoke = mount(mobile, () => []);
    await screen.findByText("A 海风");
    const field = screen.getByRole("searchbox");
    field.focus();
    fireEvent.compositionStart(field);
    fireEvent.change(field, { target: { value: "hai" } });
    fireEvent.keyDown(field, { key: "Enter", isComposing: true });
    expect(field).toHaveFocus();
    expect(field).toHaveValue("hai");
    expect(titles()).toHaveLength(4);
    fireEvent.change(field, { target: { value: "海" } });
    fireEvent.compositionEnd(field, { data: "海" });
    expect(titles()).toEqual(["A 海风", "D 微雨"]);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.librarySearchMedia, { terms: ["海"] }));
    expect(invoke.mock.calls.filter(([name]) => name === channels.librarySearchMedia)).toHaveLength(1);
  });

  it("在最近、本机、喜欢和自建列表的各自范围内合并关键词，曲名检索不加载目录", async () => {
    const invoke = mount(mobile, terms => {
      const index = terms.indexOf("海风");
      return index < 0 ? [] : [["local:1", [[index, "海风.wav"]]], ["local:2", [[index, "02 海风.wav"]]]];
    });
    await screen.findByRole("button", { name: "打开作品 C 星夜" });
    async function check(expected: string[]) {
      searchFor("   小白　 助眠 蓝屋   海风  小白  ");
      expect(await screen.findByText("音轨 · 02 海风.wav")).toBeVisible();
      expect(titles()).toEqual(expected);
      searchFor("");
    }
    await check(["A 海风", "C 星夜", "D 微雨"]);
    expect(invoke).toHaveBeenCalledWith(channels.librarySearchMedia, { terms: ["小白", "助眠", "蓝屋", "海风"] });
    if (mobile) fireEvent.click(button("Kuma 播放列表"));
    fireEvent.click(button(/^我喜欢的/));
    await screen.findByRole("button", { name: "打开作品 C 星夜" });
    await check(["A 海风", "C 星夜"]);
    if (mobile) {
      fireEvent.click(within(screen.getByLabelText("资料库导航")).getByRole("button", { name: /最近/ }));
      fireEvent.click(button("Kuma 播放列表"));
    }
    fireEvent.click(button(/^睡前/));
    await check(["C 星夜", "D 微雨"]);
    fireEvent.click(button(mobile ? "本机" : "本地文件夹"));
    await check(["A 海风", "C 星夜", "D 微雨"]);
    expect(invoke.mock.calls.some(([channel]) => channel === channels.libraryWorkFiles)).toBe(false);
  });

  it("精确番号优先，非精确按相关度，同分保持时间顺序，清空后还原", async () => {
    mount(mobile, () => []);
    await screen.findByText("C 星夜");
    searchFor("rj123456　小白");
    expect(titles()).toEqual(["C 星夜", "B RJ123456"]);
    searchFor("小白 123456");
    expect(titles()).toEqual(["C 星夜", "B RJ123456"]);
    searchFor("小白 助眠");
    expect(titles()).toEqual(["A 海风", "C 星夜", "D 微雨"]);
    searchFor("");
    expect(titles()).toEqual(works.map(work => work.title));
  });
});

it("本地路径筛选不影响自建列表已保存的搜索结果", async () => {
  mount(false, () => [], true);
  await screen.findByText("C 星夜");
  fireEvent.click(button(/^睡前/));
  searchFor("小白");
  const matches = titles();
  expect(matches).toHaveLength(3);
  fireEvent.click(button("本地文件夹"));
  fireEvent.click(button("筛选目录 A"));
  expect(titles()).toHaveLength(2);
  fireEvent.click(button(/^睡前/));
  expect(screen.queryByRole("tree", { name: "本地路径筛选" })).toBeNull();
  expect(screen.getByRole("searchbox", { name: "搜索作品" })).toHaveValue("小白");
  expect(titles()).toEqual(matches);
});

it("忽略迟到的索引结果，检索期间不提前报空，失败时保留可匹配的元数据", async () => {
  let finish!: (value: unknown) => void;
  const first = new Promise(resolve => { finish = resolve; });
  const invoke = mount(false, terms => {
    if (terms.includes("old")) return first;
    if (terms.includes("new")) return [["local:0", [[1, "new.wav"]]]];
    throw new Error("offline");
  });
  await screen.findByText("C 星夜");
  searchFor("小白 OLD");
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.librarySearchMedia, { terms: ["小白", "old"] }));
  expect(screen.queryByText("没有匹配的作品。")).toBeNull();
  searchFor("小白 NEW");
  await screen.findByText("音轨 · new.wav");
  await act(async () => finish([["local:2", [[1, "old.wav"]]]]));
  expect(titles()).toEqual(["A 海风"]);
  searchFor("小白 星夜");
  await screen.findByText(/无法搜索文件索引/);
  expect(titles()).toEqual(["C 星夜"]);
});

it("本机搜索默认按相关度，临时重新排序不会覆盖资料库偏好", async () => {
  mount(false, () => []);
  await screen.findByText("C 星夜");
  fireEvent.click(button("本地文件夹"));
  const sort = screen.getByLabelText("排序");
  fireEvent.change(sort, { target: { value: "media-desc" } });
  searchFor("RJ123456");
  expect(sort).toHaveValue("relevance");
  expect(titles()).toEqual(["C 星夜", "B RJ123456"]);
  fireEvent.change(sort, { target: { value: "title-asc" } });
  expect(titles()).toEqual(["B RJ123456", "C 星夜"]);
  searchFor("");
  expect(sort).toHaveValue("media-desc");
});
