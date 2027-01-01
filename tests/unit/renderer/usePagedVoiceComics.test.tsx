import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import { api } from "../../../src/renderer/api/client";
import { usePagedVoiceComics } from "../../../src/renderer/hooks/usePagedVoiceComics";
import type { LibraryWorkSummary } from "../../../src/shared/types";

const works = Array.from({ length: 61 }, (_, i) => ({
  id: "voice-comic:test:work:" + i, title: "作品" + i, mediaFiles: [], rootPaths: [],
  metadataJson: { genres: [i % 2 ? "奇数" : "偶数"] },
}));

type Request = { mode: string; cursor: string | null; limit: number; ids: string[] };

async function setup(beforePage?: (cursor: string | null) => Promise<void>, beforeSelection?: (ids: string[]) => Promise<void>) {
  const calls: Request[] = [];
  let rows = works;
  const client = new QueryClient();
  vi.spyOn(api, "invoke").mockImplementation(async (channel, payload) => {
    if (channel === channels.voiceComicGetConfig) return { configured: true, sourceId: "test" } as never;
    if (channel !== channels.voiceComicListWorks) throw new Error("Unexpected IPC");
    const request = payload as Request;
    calls.push(request);
    if (request.mode === "index") return rows as never;
    if (request.mode === "selection") {
      await beforeSelection?.(request.ids);
      return request.ids.flatMap(id => rows.filter(w => w.id === id)) as never;
    }
    if (request.mode !== "page") throw new Error("Unexpected full read");
    await beforePage?.(request.cursor);
    const start = Number(request.cursor);
    const end = start + request.limit;
    return { items: rows.slice(start, end), nextCursor: end < rows.length ? String(end) : null } as never;
  });
  const wrapper = ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result, rerender } = renderHook((detail: LibraryWorkSummary | null) =>
    usePagedVoiceComics(true, 12, [], true, detail), { wrapper, initialProps: null as LibraryWorkSummary | null });
  await waitFor(() => expect(result.current.displayWorks).toHaveLength(12));
  const feed = () => result.current.paging.scrollFeed;
  const cursors = () => calls.filter(r => r.mode === "page").map(r => r.cursor);
  return { result, feed, cursors, calls, client, open: rerender, replace: (updated: typeof rows) => { rows = updated; } };
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("重连只应用最后一组条件，筛选完成前仍可浏览原有深页", async () => {
  let finish!: () => void;
  const reading = new Promise<void>(resolve => { finish = resolve; });
  const { result, calls, feed } = await setup(undefined, () => reading);
  act(() => feed().loadMore());
  await waitFor(() => expect(result.current.displayWorks).toHaveLength(24));
  const previous = result.current.displayWorks;
  const key = feed().resetKey;
  try {
    act(() => onlineManager.setOnline(false));
    act(() => result.current.paging.change({ tag: "偶数" }));
    act(() => result.current.paging.change({ tag: "奇数" }));
    expect(result.current.paging.waitingForNetwork).toBe(true);
    expect(result.current.displayWorks).toBe(previous);
    expect(feed().resetKey).toBe(key);
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(calls.map(r => r.mode)).toEqual(["page", "page", "index", "selection"]));
    expect(calls.at(-1)?.ids).toEqual(works.filter((_, i) => i % 2).slice(0, 12).map(w => w.id));
    expect(result.current.paging.waitingForNetwork).toBe(false);
    expect(result.current.displayWorks).toBe(previous);
    expect(feed().resetKey).toBe(key);
    finish();
    await waitFor(() => expect(result.current.displayWorks[0]?.id).toBe(works[1].id));
    expect(feed().resetKey).not.toBe(key);
    act(() => result.current.paging.change({ tag: null }));
    expect(result.current.displayWorks).toHaveLength(24);
    expect(feed().resetKey).toBe(key);
    expect(calls).toHaveLength(4);
  } finally {
    finish();
    act(() => onlineManager.setOnline(true));
  }
});

it("迟到的扫描刷新等待用户当前的下一批，刷新半途失败仍保留深层页面，重连从新游标开始", async () => {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let second = 0;
  const { result, feed, cursors, client } = await setup(async cursor => {
    if (cursor !== "12") return;
    if (++second === 1) await blocked;
    else if (second === 2) throw new Error("offline");
  });
  const key = feed().resetKey;
  act(() => feed().loadMore());
  await waitFor(() => expect(cursors()).toEqual([null, "12"]));
  act(() => result.current.refresh());
  expect(cursors()).toEqual([null, "12"]);
  release();
  await waitFor(() => expect(result.current.failed).toBe(true));
  expect(cursors()).toEqual([null, "12", null, "12"]);
  expect(result.current.displayWorks).toHaveLength(24);
  expect(result.current.pending).toBe(false);
  expect(feed().resetKey).toBe(key);
  act(() => result.current.refresh());
  await waitFor(() => {
    expect(result.current.failed).toBe(false);
    expect(client.isFetching()).toBe(0);
  });
  act(() => feed().loadMore());
  await waitFor(() => expect(result.current.displayWorks).toHaveLength(36));
  expect(cursors()).toEqual([null, "12", null, "12", null, "12", "32"]);
});

it("扫描把作品移出所读范围时按独立索引校验，保留可播放详情且不破坏正常游标", async () => {
  const { result, open, replace, feed, cursors, calls } = await setup();
  const work = result.current.libraryWorks[11];
  open(work);
  replace([...works.filter(row => row.id !== work.id), { ...works[11], title: "现在位于末页" }]);
  act(() => result.current.refresh());
  await waitFor(() => expect(result.current.detail?.title).toBe("现在位于末页"));
  expect(result.current.paging.detailRemoved).toBe(false);
  expect(result.current.displayWorks.some(row => row.id === work.id)).toBe(false);
  expect(result.current.libraryWorks.find(row => row.id === work.id)?.title).toBe("现在位于末页");
  expect(calls.filter(row => row.mode === "selection").map(row => row.ids)).toEqual([[work.id]]);
  open(null);
  act(() => feed().loadMore());
  await waitFor(() => expect(result.current.displayWorks).toHaveLength(24));
  expect(cursors()).toEqual([null, null, "12"]);
});

it("扫描后位于预读批次的作品直接复用，不重复读取全库索引", async () => {
  const { result, open, replace, feed, calls, client } = await setup();
  act(() => feed().prepare!(1));
  await waitFor(() => expect(client.isFetching()).toBe(0));
  open(result.current.libraryWorks[11]);
  replace([...works.slice(0, 11), works[12], { ...works[11], title: "移入预读批次" }, ...works.slice(13)]);
  act(() => result.current.refresh());
  await waitFor(() => expect(result.current.detail?.title).toBe("移入预读批次"));
  expect(result.current.displayWorks).toHaveLength(12);
  expect(calls.map(row => row.mode)).toEqual(["page", "page", "page", "page"]);
});

it("回访筛选无需二次等待，内存警告仅释放闲置筛选，重新配置不沿用旧结果", async () => {
  const { result, feed, calls, cursors } = await setup();
  const change = (tag: string) => act(() => result.current.paging.change({ tag }));
  const reads = () => calls.filter(row => row.mode === "selection").length;
  change("偶数");
  await waitFor(() => expect(result.current.displayWorks[1]?.id).toBe(works[2].id));
  act(() => feed().loadMore());
  await waitFor(() => expect(result.current.displayWorks).toHaveLength(24));
  change("奇数");
  await waitFor(() => expect(result.current.displayWorks[0]?.id).toBe(works[1].id));
  change("偶数");
  expect(result.current.pending).toBe(false);
  expect(result.current.displayWorks).toHaveLength(24);
  expect(reads()).toBe(3);
  act(() => { window.dispatchEvent(new CustomEvent("kuma:audio-session", { detail: "memory-warning" })); });
  expect(result.current.displayWorks).toHaveLength(24);
  change("奇数");
  await waitFor(() => expect(result.current.displayWorks[0]?.id).toBe(works[1].id));
  expect(reads()).toBe(4);
  expect(cursors()).toEqual([null]);
  act(() => result.current.reset());
  await waitFor(() => expect(result.current.displayWorks).toHaveLength(12));
  change("偶数");
  await waitFor(() => expect(result.current.displayWorks[1]?.id).toBe(works[2].id));
  expect(reads()).toBe(5);
  expect(cursors()).toEqual([null, null]);
});

it("正在读取的筛选结果允许折返接手，不重复提交选取请求", async () => {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const { result, calls } = await setup(undefined, async ids => { if (ids[0] === works[0].id) await blocked; });
  act(() => result.current.paging.change({ tag: "偶数" }));
  await waitFor(() => expect(calls.filter(row => row.mode === "selection")).toHaveLength(1));
  act(() => result.current.paging.change({ tag: "奇数" }));
  await waitFor(() => expect(result.current.displayWorks[0]?.id).toBe(works[1].id));
  act(() => result.current.paging.change({ tag: "偶数" }));
  release();
  await waitFor(() => expect(result.current.displayWorks[0]?.id).toBe(works[0].id));
  expect(calls.filter(row => row.mode === "selection")).toHaveLength(2);
});

it("筛选深页原地刷新，停用的旧筛选在回访时核对索引", async () => {
  const { result, feed, replace } = await setup();
  act(() => result.current.paging.change({ tag: "奇数" }));
  await waitFor(() => expect(result.current.displayWorks[0]?.id).toBe(works[1].id));
  act(() => result.current.paging.change({ tag: "偶数" }));
  await waitFor(() => expect(result.current.displayWorks[0]?.id).toBe(works[0].id));
  act(() => feed().loadMore());
  await waitFor(() => expect(result.current.displayWorks).toHaveLength(24));
  replace(works.map(row => ({ ...row, title: row.title + " 已更新" })));
  act(() => result.current.refresh());
  expect(result.current.displayWorks).toHaveLength(24);
  await waitFor(() => expect(result.current.displayWorks[23]?.title).toBe("作品46 已更新"));
  act(() => result.current.paging.change({ tag: "奇数" }));
  expect(result.current.pending).toBe(false);
  await waitFor(() => expect(result.current.displayWorks[0]?.title).toBe("作品1 已更新"));
});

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
