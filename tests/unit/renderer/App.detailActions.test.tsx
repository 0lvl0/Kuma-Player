import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "../../../src/renderer/App";
import { openPlaylist } from "./openLibrarySection";
import { openOnlineLibrary } from "./openOnlineLibrary";
import { channels } from "../../../src/main/ipc/channels";
import type { LibraryCollectionSummary } from "../../../src/shared/types";

function holdRead() {
  let finish!: () => void;
  const promise = new Promise<void>(resolve => { finish = resolve; });
  return { promise, release: () => act(async () => { finish(); await promise; }) };
}

function install(asmr = false, failFirst = false, delayed?: {
  read: number; lists?: Promise<void>; works?: Promise<void>; nextWorks?: () => Promise<void>;
  member?: boolean; removeFails?: boolean; remember?: Promise<void>;
}) {
  const root = {
    id: 9, type: "kikoeru", workDirectoryDepth: 1, status: "available", workCount: 1,
    path: asmr ? "https://api.asmr-200.com" : "http://library.test", name: asmr ? "ASMR.ONE" : "Kikoeru",
  };
  const work = {
    id: "kikoeru:root-9:42", title: "林间小路", creator: "青山", sourceType: "kikoeru", rootPaths: [root.path],
    workKind: "folder", externalId: "RJ01000001", rjCode: "RJ01000001", language: "ja",
    coverPath: root.path + "/api/cover/42", audioCount: 1, videoCount: 0, imageCount: 0, hasSubtitles: true,
    progress: 0, mediaFiles: [], subtitleFiles: [],
    metadataJson: {provider:"kikoeru", kikoeruWorkId: "42", durationMs: 156000, voiceActors:["小林"], extra: "do-not-copy"},
  };
  let lists: LibraryCollectionSummary[] = [{id: 2,name:"雨声",workIds:delayed?.member ? [work.id] : []}];
  let indexed = !!delayed?.member;
  let listReads = 0;
  let workReads = 0;
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    switch (channel) {
      case channels.libraryListRoots: return [root];
      case channels.collectionList: {
        const snapshot = lists;
        listReads++;
        if (delayed?.member && listReads > delayed.read) throw new Error("列表暂时无法读取");
        if (listReads === delayed?.read) await delayed.lists;
        return snapshot;
      }
      case channels.libraryListWorks: {
        // Opening 播放列表 reads the index before the user switches to 自建列表.
        // Capture it before a delayed read so a later addition cannot alter that snapshot.
        const snapshot = indexed ? [work] : [];
        if (++workReads === delayed?.read) await delayed.works;
        else if (delayed && workReads === delayed.read + 1) await delayed.nextWorks?.();
        return snapshot;
      }
      case channels.playbackRememberWork:
        if (delayed?.remember) await delayed.remember;
        return {ok: true, lastPlayedAt: "2026-12-30T10:20:00Z"};
      case channels.playbackSaveState: return {ok: true, progress: 0.75};
      case channels.collectionCreate: {
        const created = {id: 3, name: (payload as {name: string}).name, workIds: []};
        lists = [...lists, created];
        return created;
      }
      case channels.collectionRename: {
        const {collectionId, name} = payload as {collectionId: number; name: string};
        lists = lists.map(list => list.id === collectionId ? {...list, name} : list);
        return {ok: true};
      }
      case channels.collectionDelete:
        lists = lists.filter(list => list.id !== (payload as {collectionId: number}).collectionId);
        return {ok: true};
      case channels.collectionRemoveWork:
        if (delayed?.removeFails) throw new Error("无法移除作品");
        lists = lists.map(list => ({...list, workIds: list.workIds.filter(id => id !== work.id)}));
        return {ok: true};
      case channels.favoriteList: case channels.kikoeruAccounts: return [];
      case channels.kikoeruListWorks: return {items:[work], currentPage:1, totalCount:1, pageSize:40, totalPages:1};
      case channels.kikoeruGetWork: return work;
      case channels.kikoeruGetTracks: return {
        audioCount:1,videoCount:0,imageCount:0,hasSubtitles:true,subtitleFiles:[],
        mediaFiles: [{type:"audio",path:"/media/42",relativePath:"01.wav",url:root.path+"/api/media/42"}],
      };
      case channels.collectionAddWork: {
        if (failFirst) { failFirst = false; throw new Error("列表暂时不可用"); }
        const input = payload as {workId: string;collectionId?:number;newName?:string};
        const id = input.collectionId ?? 3;
        indexed = true;
        if (input.newName) lists = [...lists, {id,name:input.newName,workIds:[]}];
        lists = lists.map(list => list.id === id ? {...list,workIds:[input.workId]} : list);
        return {ok:true, added:true, collectionId:id};
      }
      default: return null;
    }
  });
  window.dlsitePlayer = { isTauri:true, invoke:invoke as Window["dlsitePlayer"]["invoke"], on:()=>()=>{} };
  render(<App />);
  return {invoke,work, clearIndex: () => { indexed = false; }};
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(()=>{});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(()=>{});
});
afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

it.each([true,false])("adds a never-played online work to a local collection, asmr=%s", async asmr => {
  const {invoke,work} = install(asmr);
  openOnlineLibrary(asmr ? "ASMR.ONE" : "Kikoeru");
  const card = await screen.findByRole("button",{name:"选择作品 林间小路"});
  expect(card).not.toHaveAttribute("title");
  expect(card.querySelector(".fs-cover-frame [title]")).toBeNull();
  fireEvent.click(card);
  const add = await screen.findByRole("button",{name:asmr ? "添加到播放列表" : "添加到 Kuma 播放列表"});
  await screen.findByRole("button",{name:"播放第一轨 01.wav"});
  fireEvent.click(add);
  if (asmr) fireEvent.click(screen.getByRole("menuitem",{name:"Kuma 播放列表"}));
  fireEvent.click(await screen.findByRole("button",{name:"加入 雨声"}));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByText("已添加到 Kuma 播放列表：林间小路")).toBeVisible();
  const payload = invoke.mock.calls.find(([c])=>c===channels.collectionAddWork)?.[1];
  expect(payload).toMatchObject({collectionId:2,workId:work.id,remote:{
    id:work.id,mediaFiles:[],subtitleFiles:[],metadataJson:{kikoeruWorkId:"42"},
  }});
  expect(JSON.stringify(payload)).not.toMatch(/do-not-copy|api\/media/);
  expect(invoke.mock.calls.some(([c]) => c===channels.playbackRememberWork || c===channels.asmrPlaylistsSetMembership)).toBe(false);
  fireEvent.contextMenu(add);
  fireEvent.click(screen.getByRole("menuitem",{name:"添加到 Kuma 播放列表"}));
  const dialog = within(screen.getByRole("dialog",{name:"添加到 Kuma 播放列表"}));
  expect(dialog.getByRole("button",{name:"已加入 雨声"})).toBeDisabled();
  fireEvent.click(dialog.getByRole("button",{name:"关闭列表选择"}));
  openPlaylist("自建列表");
  fireEvent.click(screen.getByRole("button",{name:"雨声"}));
  expect(await screen.findByRole("button",{name:"打开作品 林间小路"})).toBeVisible();
  fireEvent.click(screen.getByRole("button",{name:"播放列表"}));
  await screen.findByRole("region", { name: "快速开始" });
  expect(screen.queryByRole("button",{name:"打开作品 林间小路"})).toBeNull();
});

it("keeps a failed create-and-add editable and commits a trimmed name without leaving details", async () => {
  const {invoke,work} = install(false,true);
  openOnlineLibrary("Kikoeru");
  fireEvent.click(await screen.findByRole("button",{name:"选择作品 林间小路"}));
  fireEvent.click(await screen.findByRole("button",{name:"添加到 Kuma 播放列表"}));
  const field = screen.getByRole("textbox",{name:"新列表名称"});
  const save = screen.getByRole("button",{name:"新建并添加"});
  expect(save).toBeDisabled();
  fireEvent.change(field,{target:{value:"  睡前听  "}});
  fireEvent.click(save);
  expect(await screen.findByRole("alert")).toHaveTextContent("列表暂时不可用");
  expect(field).toHaveValue("  睡前听  ");
  fireEvent.click(save);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByRole("region",{name:"作品详情"})).toBeVisible();
  expect(invoke).toHaveBeenCalledWith(channels.collectionAddWork, expect.objectContaining({workId:work.id,newName:"睡前听"}));
  openPlaylist("自建列表");
  expect(await screen.findByRole("button",{name:"睡前听"})).toBeVisible();
});

it.each(["lists", "works"] as const)("启动读取 %s 晚到时仍显示旧列表、新建列表及刚加入的未播放作品", async delayed => {
  const gate = holdRead();
  const history = holdRead();
  const {invoke} = install(false, false, {read: 1, [delayed]: gate.promise, nextWorks: () => history.promise});
  openOnlineLibrary("Kikoeru");
  fireEvent.click(await screen.findByRole("button", {name: "选择作品 林间小路"}));
  fireEvent.click(await screen.findByRole("button", {name: "添加到 Kuma 播放列表"}));
  fireEvent.change(screen.getByRole("textbox", {name: "新列表名称"}), {target: {value: "睡前听"}});
  fireEvent.click(screen.getByRole("button", {name: "新建并添加"}));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await gate.release();
  openPlaylist("自建列表");
  expect(screen.getByRole("button", {name: "雨声"})).toBeVisible();
  fireEvent.click(screen.getByRole("button", {name: "睡前听"}));
  expect(await screen.findByRole("button", {name: "打开作品 林间小路"})).toBeVisible();
  await history.release();
  expect(screen.getByRole("button", {name: "打开作品 林间小路"})).toBeVisible();
  expect(invoke.mock.calls.filter(([c]) => c === channels.collectionList)).toHaveLength(1);
});

it.each([false, true])("移除作品只看写入结果，迟到的刷新不能改写列表，移除失败 %s", async removeFails => {
  const gate = holdRead();
  const {invoke, work} = install(false, false, {read: 2, lists: gate.promise, member: true, removeFails});
  openPlaylist("自建列表");
  fireEvent.click(await screen.findByRole("button", {name: "雨声"}));
  fireEvent.click(screen.getByTitle("刷新列表及作品资料"));
  fireEvent.click(await screen.findByRole("button", {name: "管理列表 林间小路"}));
  fireEvent.click(screen.getByRole("button", {name: "从当前列表移除 林间小路"}));
  await screen.findByText(removeFails ? "无法移除作品" : "已从列表移除：林间小路");
  expect(invoke).toHaveBeenCalledWith(channels.collectionRemoveWork, {collectionId: 2, workId: work.id});
  await gate.release();
  expect(!!screen.queryByRole("button", {name: "打开作品 林间小路"})).toBe(removeFails);
  expect(invoke.mock.calls.filter(([c]) => c === channels.collectionList)).toHaveLength(2);
});

it("刷新过程中加入已有列表的未播放作品不会被旧列表或旧索引覆盖", async () => {
  const gate = holdRead();
  const {invoke, clearIndex} = install(false, false, {read: 2, lists: gate.promise, works: gate.promise});
  openPlaylist("自建列表");
  fireEvent.click(await screen.findByRole("button", {name: "雨声"}));
  fireEvent.click(screen.getByTitle("刷新列表及作品资料"));
  openOnlineLibrary("Kikoeru");
  fireEvent.click(await screen.findByRole("button", {name: "选择作品 林间小路"}));
  fireEvent.click(await screen.findByRole("button", {name: "添加到 Kuma 播放列表"}));
  fireEvent.click(screen.getByRole("button", {name: "加入 雨声"}));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await gate.release();
  openPlaylist("自建列表");
  fireEvent.click(screen.getByRole("button", {name: "雨声"}));
  expect(await screen.findByRole("button", {name: "打开作品 林间小路"})).toBeVisible();
  expect(invoke.mock.calls.filter(([c]) => c === channels.collectionList)).toHaveLength(2);
  clearIndex();
  fireEvent.click(screen.getByTitle("刷新列表及作品资料"));
  await waitFor(() => expect(screen.queryByRole("button", {name: "打开作品 林间小路"})).toBeNull());
});

it.each(["重命名", "删除列表"])("手动刷新后%s，迟到的旧名称和已删列表不会重新出现", async action => {
  const gate = holdRead();
  install(false, false, {read: 2, lists: gate.promise});
  openPlaylist("自建列表");
  fireEvent.click(await screen.findByRole("button", {name: "雨声"}));
  fireEvent.click(screen.getByTitle("刷新列表及作品资料"));
  fireEvent.click(screen.getByRole("button", {name: "返回自建列表"}));
  fireEvent.contextMenu(screen.getByRole("button", {name: "雨声"}));
  fireEvent.click(screen.getByRole("menuitem", {name: action}));
  if (action === "重命名") {
    fireEvent.change(screen.getByLabelText("列表名称"), {target: {value: "夜雨"}});
    fireEvent.click(screen.getByRole("button", {name: action}));
  } else {
    fireEvent.click(screen.getByRole("button", {name: "确认删除"}));
  }
  await waitFor(() => expect(screen.queryByRole("button", {name: "雨声"})).toBeNull());
  await gate.release();
  expect(screen.queryByRole("button", {name: "雨声"})).toBeNull();
  if (action === "重命名") expect(screen.getByRole("button", {name: "夜雨"})).toBeVisible();
});

it("新建列表后手动刷新并删除原列表，启动读取晚到不会恢复已删列表", async () => {
  const gate = holdRead();
  install(false, false, {read: 1, lists: gate.promise});
  openPlaylist("自建列表");
  fireEvent.click(screen.getByRole("button", {name: "新建列表"}));
  fireEvent.change(screen.getByLabelText("新列表名称"), {target: {value: "睡前听"}});
  fireEvent.click(screen.getByRole("button", {name: "创建"}));
  await screen.findByRole("heading", {name: "睡前听"});
  fireEvent.click(screen.getByTitle("刷新列表及作品资料"));
  fireEvent.click(screen.getByRole("button", {name: "返回自建列表"}));
  fireEvent.contextMenu(await screen.findByRole("button", {name: "雨声"}));
  fireEvent.click(screen.getByRole("menuitem", {name: "删除列表"}));
  fireEvent.click(screen.getByRole("button", {name: "确认删除"}));
  await waitFor(() => expect(screen.queryByRole("button", {name: "雨声"})).toBeNull());
  await gate.release();
  expect(screen.queryByRole("button", {name: "雨声"})).toBeNull();
  expect(screen.getByRole("button", {name: "睡前听"})).toBeVisible();
});

it("启动时刷新最近播放失败会结束等待，后到的启动结果不会再次进入加载状态", async () => {
  const initial = holdRead();
  install(false, false, {read: 1, works: initial.promise, nextWorks: async () => { throw new Error("索引读取失败"); }});
  fireEvent.click(screen.getByRole("button", {name: "播放列表"}));
  await screen.findByText("索引读取失败");
  expect(screen.queryByText("正在读取播放记录…")).toBeNull();
  await initial.release();
  expect(screen.queryByText("正在读取播放记录…")).toBeNull();
  expect(screen.getByRole("button", {name: "重新读取"})).toBeVisible();
  expect(screen.queryByRole("region", {name: "快速开始"})).toBeNull();
  fireEvent.click(screen.getByRole("button", {name: "重新读取"}));
  expect(await screen.findByRole("region", {name: "快速开始"})).toBeVisible();
  expect(screen.queryByText("索引读取失败")).toBeNull();
});

it.each(["新加入列表", "未收藏", "已在列表", "先存进度", "索引先到"])("播放与启动读取交错时保留续播记录和进度，%s", async state => {
  const initial = holdRead();
  const next = holdRead();
  const remember = state === "先存进度" || state === "索引先到" ? holdRead() : null;
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const {invoke} = install(false, false, {read: 1, works: initial.promise, nextWorks: () => next.promise,
    member: state === "已在列表", remember: remember?.promise});
  openOnlineLibrary("Kikoeru");
  fireEvent.click(await screen.findByRole("button", {name: "选择作品 林间小路"}));
  if (state === "新加入列表") {
    fireEvent.click(await screen.findByRole("button", {name: "添加到 Kuma 播放列表"}));
    fireEvent.click(await screen.findByRole("button", {name: "加入 雨声"}));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  }
  fireEvent.click(await screen.findByRole("button", {name: "播放第一轨 01.wav"}));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.playbackRememberWork, expect.anything()));
  const audio = document.querySelector("audio")!;
  Object.defineProperty(audio, "duration", {value: 100, configurable: true});
  audio.currentTime = 75;
  fireEvent.pause(audio);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.playbackSaveState, expect.objectContaining({positionMs: 75000})));
  if (state === "先存进度") await remember!.release();
  await initial.release();
  if (state === "索引先到") await remember!.release();
  fireEvent.click(screen.getByRole("button", {name: "播放列表"}));
  expect(screen.getByRole("button", {name: "打开作品 林间小路"})).toHaveAccessibleDescription("播放进度 75%");
  await next.release();
  expect(screen.queryByRole("button", {name: "打开作品 林间小路"})).toBeNull();
});
