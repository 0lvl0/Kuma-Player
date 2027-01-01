import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import { api } from "../../../src/renderer/api/client";
import { usePagedVoiceComics } from "../../../src/renderer/hooks/usePagedVoiceComics";

const rows = (sourceId: string) => Array.from({ length: 37 }, (_, i) => ({
  id: `voice-comic:${sourceId}:work:${i}`, title: `目录${i}`, rjCode: `BJ${100000 + i}`, rootPaths: [`目录${i}`],
  mediaFiles: [{ id: `version${i}`, relativePath: "视频.mp4", type: "video" }],
  metadataJson: {
    genres: ["日常", i % 2 ? "奇数" : "偶数"],
    created_at: new Date(Date.UTC(2025, 0, i + 1)).toISOString(),
    voiceComicEditions: { [`version${i}`]: i % 2 ? "original" : "translated" },
  },
}));

type Request = { mode: string; sourceId: string; cursor: string | null; limit: number; ids: string[] };

function setup(configured = true, beforePage?: (cursor: string | null) => Promise<void>) {
  const client = new QueryClient();
  const local = rows("local");
  const nas = rows("nas");
  const ipc = vi.spyOn(api, "invoke").mockImplementation(async (channel, payload) => {
    if (channel === channels.voiceComicGetConfig) return { configured, sourceId: configured ? "nas" : null } as never;
    const request = payload as Request;
    const works = channel === channels.voiceComicLocalList && request.sourceId === "local" ? local
      : channel === channels.voiceComicListWorks && request.sourceId === "nas" ? nas : null;
    if (!works) throw new Error("错误的漫画来源");
    if (request.mode === "index") return works.slice() as never;
    if (request.mode === "selection") return request.ids.map(id => works.find(w => w.id === id)) as never;
    if (request.mode !== "page") throw new Error("不允许整库读取");
    const start = Number(request.cursor);
    const end = start + request.limit;
    const items = works.slice(start, end);
    await beforePage?.(request.cursor);
    return { items, nextCursor: end < works.length ? String(end) : null, totalCount: works.length } as never;
  });
  const wrapper = ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { wrapper, local, nas, ipc };
}

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  vi.restoreAllMocks();
});

it("无网络也能翻到末页、用全库标签和版本筛选、排序、搜索编号并刷新本地列表", async () => {
  onlineManager.setOnline(false);
  const { wrapper, local, nas, ipc } = setup();
  const { result } = renderHook(() => usePagedVoiceComics(true, 12, [], true, null, true, [], true), { wrapper });
  const paging = () => result.current.paging;
  expect(result.current.sourceId).toBe("local");
  await waitFor(() => expect(result.current.displayWorks).toHaveLength(12));
  for (const size of [24, 36, 37]) {
    act(() => paging().scrollFeed.loadMore());
    await waitFor(() => expect(result.current.displayWorks).toHaveLength(size));
  }
  expect(paging().scrollFeed.hasMore).toBe(false);
  expect(paging().waitingForNetwork).toBe(false);
  act(() => paging().setTagsOpen(true));
  await waitFor(() => expect(paging().tags).toContainEqual({ name: "日常", label: "日常", count: 37 }));
  act(() => paging().change({ edition: "translated", sort: "added", tag: "日常" }));
  await waitFor(() => expect(result.current.displayWorks[0]?.id).toBe(local[36].id));
  expect(paging().total).toBe(19);
  act(() => paging().scrollFeed.loadMore());
  await waitFor(() => expect(result.current.displayWorks.map(work => work.id))
    .toEqual(local.filter((_, i) => !(i % 2)).reverse().map(work => work.id)));
  act(() => paging().change({ query: local[30].rjCode }));
  await waitFor(() => expect(result.current.displayWorks.map(work => work.id)).toEqual([local[30].id]));
  await act(() => result.current.refreshCollection([local[0].id, nas[0].id]));
  expect(ipc).toHaveBeenCalledWith(channels.voiceComicLocalList, { mode: "selection", sourceId: "local", ids: [local[0].id] });
  await act(() => result.current.reconnect());
  await waitFor(() => expect(result.current.updating).toBe(false));
  expect(ipc.mock.calls.every(([channel, payload]) => channel === channels.voiceComicLocalList
    && (payload as Request).sourceId === "local")).toBe(true);
});

it("元数据补全后保留筛选深页和锚点，两套资料库独立刷新、重置", async () => {
  const { wrapper, local, nas, ipc } = setup();
  const { result } = renderHook(() => ({
    nas: usePagedVoiceComics(true, 12, []),
    local: usePagedVoiceComics(true, 12, [], true, null, true, [], true),
  }), { wrapper });
  const here = () => result.current.local;
  const remote = () => result.current.nas;
  await waitFor(() => expect(remote().sourceId).toBe("nas"));
  act(() => { here().paging.change({ tag: "日常" }); remote().paging.change({ tag: "奇数" }); });
  await waitFor(() => {
    expect(here().paging.total).toBe(37);
    expect(here().paging.retainingGrid).toBe(false);
    expect(here().displayWorks).toHaveLength(12);
    expect(remote().displayWorks[0]?.id).toBe(nas[1].id);
  });
  act(() => here().paging.scrollFeed.loadMore());
  await waitFor(() => expect(here().displayWorks).toHaveLength(24));
  const key = here().paging.scrollFeed.resetKey;
  const position = { id: local[23].id, top: 17 };
  here().paging.positions.set(key, position);
  const oldNas = remote().displayWorks;
  const enriched = { ...local[23].metadataJson, work_name: "正式名称", genres: ["日常", "新增标签"] };
  local[23] = { ...local[23], metadataJson: enriched };
  ipc.mockClear();
  await act(() => here().refreshMetadata());
  await waitFor(() => expect(here().displayWorks[23]?.title).toBe("正式名称"));
  expect(here().libraryWorks.find(w => w.id === position.id)?.rootPaths).toEqual(["目录23"]);
  expect(here().paging.tags.map(tag => tag.name)).toContain("新增标签");
  expect(here().paging.filters.tag).toBe("日常");
  expect(here().paging.scrollFeed.resetKey).toBe(key);
  expect(here().paging.positions.get(key)).toEqual(position);
  act(() => here().reset());
  await waitFor(() => expect(here().displayWorks).toHaveLength(12));
  expect(remote().displayWorks).toBe(oldNas);
  expect(remote().paging.filters.tag).toBe("奇数");
  expect(ipc.mock.calls.every(([channel]) => channel === channels.voiceComicLocalList)).toBe(true);
  const oldLocal = here().displayWorks;
  act(() => remote().reset());
  await waitFor(() => expect(remote().sourceId).toBe("nas"));
  expect(here().displayWorks).toBe(oldLocal);
});

it("切到其他资料库时补全已缓存的本机页和标签，返回时直接读到新内容", async () => {
  const { wrapper, local, ipc } = setup();
  const { result, rerender } = renderHook(visible => usePagedVoiceComics(true, 12, [], visible, null, visible, [], true),
    { wrapper, initialProps: true });
  act(() => result.current.paging.setTagsOpen(true));
  await waitFor(() => {
    expect(result.current.displayWorks).toHaveLength(12);
    expect(result.current.paging.tagsLoading).toBe(false);
  });
  act(() => result.current.paging.setTagsOpen(false));
  rerender(false);
  ipc.mockClear();
  local[0] = { ...local[0], title: "新标题", metadataJson: { ...local[0].metadataJson, genres: ["新标签"] } };
  await act(() => result.current.refreshMetadata());
  rerender(true);
  expect(result.current.displayWorks[0]?.title).toBe("新标题");
  expect(result.current.paging.tags.map(tag => tag.name)).toContain("新标签");
  expect(ipc).toHaveBeenCalledTimes(2);
});

it("补全在下一页读取期间完成，等待旧页后刷新，不额外读取尚未使用的索引", async () => {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const { wrapper, local, ipc } = setup(true, async cursor => { if (cursor) await blocked; });
  const { result } = renderHook(() => usePagedVoiceComics(true, 12, [], true, null, true, [], true), { wrapper });
  await waitFor(() => expect(result.current.displayWorks).toHaveLength(12));
  act(() => result.current.paging.scrollFeed.loadMore());
  await waitFor(() => expect(ipc).toHaveBeenCalledTimes(2));
  local[21] = { ...local[21], title: "新名称" };
  await act(async () => {
    const refreshing = result.current.refreshMetadata();
    release();
    await refreshing;
  });
  await waitFor(() => expect(result.current.displayWorks[21]?.title).toBe("新名称"));
  expect(ipc.mock.calls.map(([, payload]) => (payload as Request).mode)).toEqual(["page", "page", "page", "page"]);
});

it("未启用或没有分页大小时，主动刷新和重试也不产生读取，未配置 NAS 与本地独立", async () => {
  const { wrapper, ipc } = setup(false);
  const { result, rerender } = renderHook(({ enabled, size }) => ({
    nas: usePagedVoiceComics(enabled, size, []),
    local: usePagedVoiceComics(enabled, size, [], false, null, false, [], true),
  }), { wrapper, initialProps: { enabled: false, size: 12 as number | undefined } });
  for (const props of [{ enabled: false, size: 12 }, { enabled: true, size: undefined }]) {
    rerender(props);
    for (const source of Object.values(result.current)) {
      expect(source.sourceId).toBeUndefined();
      expect(source.pending).toBe(false);
      await act(async () => {
        source.refresh();
        source.paging.retryTags();
        await source.refreshMetadata();
        await source.refreshCollection([]);
        await source.reconnect();
      });
    }
  }
  expect(ipc).not.toHaveBeenCalled();
  rerender({ enabled: true, size: 12 });
  await act(() => result.current.local.refreshMetadata());
  await waitFor(() => expect(result.current.nas.sourceId).toBeNull());
  expect(result.current.local.sourceId).toBe("local");
  expect(result.current.local.unconfigured).toBe(false);
  expect(ipc.mock.calls.map(([channel]) => channel)).toEqual([channels.voiceComicGetConfig]);
});
