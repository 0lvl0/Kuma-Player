import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "../../../src/renderer/App";
import { channels } from "../../../src/main/ipc/channels";
import type { LibraryCollectionSummary } from "../../../src/shared/types";

function install(asmr = false, failFirst = false) {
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
  let lists: LibraryCollectionSummary[] = [{id: 2,name:"雨声",workIds:[]}];
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    switch (channel) {
      case channels.libraryListRoots: return [root];
      case channels.collectionList: return lists;
      case channels.libraryListWorks: case channels.favoriteList: case channels.kikoeruAccounts: return [];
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
        if (input.newName) lists = [...lists, {id,name:input.newName,workIds:[]}];
        lists = lists.map(list => list.id === id ? {...list,workIds:[input.workId]} : list);
        return {ok:true, added:true, collectionId:id};
      }
      default: return null;
    }
  });
  window.dlsitePlayer = { isTauri:true, invoke:invoke as Window["dlsitePlayer"]["invoke"], on:()=>()=>{} };
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: asmr ? "ASMR.ONE" : "Kikoeru" }));
  return {invoke,work};
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(()=>{});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(()=>{});
});
afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

it.each([true,false])("adds a never-played online work to a local collection, asmr=%s", async asmr => {
  const {invoke,work} = install(asmr);
  const card = await screen.findByRole("button",{name:"选择作品 林间小路"});
  expect(card).not.toHaveAttribute("title");
  expect(card.querySelector(".fs-cover-frame [title]")).toBeNull();
  fireEvent.click(card);
  const add = await screen.findByRole("button",{name:"添加到 Kuma 播放列表"});
  await screen.findByRole("button",{name:"播放第一轨 01.wav"});
  fireEvent.click(add);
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
  fireEvent.click(screen.getByRole("button",{name:"雨声"}));
  expect(await screen.findByRole("button",{name:"打开作品 林间小路"})).toBeVisible();
  fireEvent.click(screen.getByRole("button",{name:"最近播放"}));
  await screen.findByRole("region", { name: "快速开始" });
  expect(screen.queryByRole("button",{name:"打开作品 林间小路"})).toBeNull();
});

it("keeps a failed create-and-add editable and commits a trimmed name without leaving details", async () => {
  const {invoke,work} = install(false,true);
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
  await screen.findByRole("button",{name:"睡前听"});
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("region",{name:"作品详情"})).toBeVisible();
  expect(invoke).toHaveBeenCalledWith(channels.collectionAddWork, expect.objectContaining({workId:work.id,newName:"睡前听"}));
});
