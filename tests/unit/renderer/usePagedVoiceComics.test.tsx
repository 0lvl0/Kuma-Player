import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import { api } from "../../../src/renderer/api/client";
import { usePagedVoiceComics } from "../../../src/renderer/hooks/usePagedVoiceComics";

const works = Array.from({ length: 61 }, (_, i) => ({
  id: "voice-comic:test:work:" + i, title: "作品" + i, mediaFiles: [], rootPaths: [],
  metadataJson: { genres: [i % 2 ? "奇数" : "偶数"] },
}));

type Request = { mode: string; cursor: string | null; limit: number; ids: string[] };

async function setup(beforePage?: (cursor: string | null) => Promise<void>) {
  const calls: Request[] = [];
  const client = new QueryClient();
  vi.spyOn(api, "invoke").mockImplementation(async (channel, payload) => {
    if (channel === channels.voiceComicGetConfig) return { configured: true, sourceId: "test" } as never;
    if (channel !== channels.voiceComicListWorks) throw new Error("Unexpected IPC");
    const request = payload as Request;
    calls.push(request);
    if (request.mode === "index") return works as never;
    if (request.mode === "selection") return request.ids.map(id => works.find(w => w.id === id)) as never;
    if (request.mode !== "page") throw new Error("Unexpected full read");
    await beforePage?.(request.cursor);
    const start = Number(request.cursor);
    const end = start + request.limit;
    return { items: works.slice(start, end), nextCursor: end < works.length ? String(end) : null } as never;
  });
  const wrapper = ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => usePagedVoiceComics(true, 12, []), { wrapper });
  await waitFor(() => expect(result.current.displayWorks).toHaveLength(12));
  const feed = () => result.current.paging.scrollFeed;
  const cursors = () => calls.filter(r => r.mode === "page").map(r => r.cursor);
  return { result, feed, cursors, calls, client };
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("按顺序预读至多两页，不提前渲染或请求索引，滚动时直接发布已备页", async () => {
  const { result, feed, calls, client } = await setup();
  const first = result.current.displayWorks;
  act(() => { feed().prepare!(1); feed().prepare!(2); feed().prepare!(2); });
  await waitFor(() => {
    expect(calls.map(c => c.cursor)).toEqual([null, "12", "32"]);
    expect(client.isFetching()).toBe(0);
  });
  expect(result.current.displayWorks).toBe(first);
  expect(feed().loading).toBe(false);
  for (const count of [24, 36]) {
    act(() => feed().loadMore());
    expect(feed().loading).toBe(false);
    expect(result.current.displayWorks.map(w => w.id)).toEqual(works.slice(0, count).map(w => w.id));
  }
  expect(calls).toHaveLength(3);
});

it("滑过预读进度后接手同一游标，后页继续预读，无需再次滚动", async () => {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const { result, cursors, feed } = await setup(async cursor => { if (cursor === "12") await blocked; });
  act(() => feed().prepare!(2));
  await waitFor(() => expect(cursors()).toEqual([null, "12"]));
  expect(feed().loading).toBe(false);
  act(() => { feed().loadMore(); feed().loadMore(); });
  expect(feed().loading).toBe(true);
  expect(cursors()).toEqual([null, "12"]);
  release();
  await waitFor(() => expect(cursors()).toEqual([null, "12", "32"]));
  expect(result.current.displayWorks).toHaveLength(24);
  expect(feed().loading).toBe(false);
});

it("筛选结果和普通浏览各自保留游标，已预读到末页时仍能逐页展示", async () => {
  const { result, calls, feed, cursors, client } = await setup();
  act(() => feed().prepare!(1));
  await waitFor(() => expect(cursors()).toEqual([null, "12"]));
  act(() => result.current.paging.change({ tag: "偶数" }));
  await waitFor(() => expect(result.current.displayWorks[1]?.id).toBe(works[2].id));
  act(() => feed().prepare!(2));
  await waitFor(() => {
    expect(calls.filter(c => c.mode === "selection")).toHaveLength(3);
    expect(client.isFetching()).toBe(0);
  });
  expect(feed().hasMore).toBe(true);
  for (const count of [24, 31]) {
    act(() => feed().loadMore());
    expect(result.current.displayWorks).toHaveLength(count);
  }
  expect(feed().hasMore).toBe(false);
  act(() => result.current.paging.change({ tag: null }));
  expect(result.current.displayWorks).toHaveLength(12);
  act(() => feed().loadMore());
  expect(result.current.displayWorks).toHaveLength(24);
  expect(cursors()).toEqual([null, "12"]);
});

it("预读失败不挤掉已读内容，实际需要时重试同一游标，失败可手动恢复", async () => {
  let failures = 2;
  const { result, feed, cursors, client } = await setup(async cursor => {
    if (cursor === "12" && failures-- > 0) throw new Error("offline");
  });
  act(() => feed().prepare!(1));
  await waitFor(() => {
    expect(cursors()).toEqual([null, "12"]);
    expect(client.isFetching()).toBe(0);
  });
  expect(feed().error).toBeNull();
  act(() => feed().loadMore());
  await waitFor(() => expect(feed().error).toBeTruthy());
  expect(result.current.displayWorks).toHaveLength(12);
  act(() => feed().loadMore());
  await waitFor(() => expect(result.current.displayWorks).toHaveLength(24));
  expect(feed().error).toBeNull();
  expect(cursors()).toEqual([null, "12", "12", "12"]);
});

it("漫画合并传输后按用户所选的每批数量显示，末批不漏项", async () => {
  const {result,feed,calls,client} = await setup();
  for (const limit of [24,36,48,60,61]) {
    act(() => {feed().prepare!(2);});
    await waitFor(() => expect(client.isFetching()).toBe(0));
    act(() => feed().loadMore());
    await waitFor(() => expect(result.current.displayWorks.map(w=>w.id)).toEqual(works.slice(0,limit).map(w=>w.id)));
  }
  expect(calls.map(r=>r.cursor)).toEqual([null,"12","32","52"]);
  expect(feed().hasMore).toBe(false);
});
