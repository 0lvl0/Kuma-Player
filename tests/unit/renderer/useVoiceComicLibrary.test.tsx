import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import { api } from "../../../src/renderer/api/client";
import { useVoiceComicLibrary } from "../../../src/renderer/hooks/useVoiceComicLibrary";
import type { LibraryWorkSummary } from "../../../src/shared/types";

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function comic(id: string, title: string): LibraryWorkSummary {
  return {
    id: "voice-comic:test:work:" + id, title, rootPaths: [], metadataJson: {},
    sourceType: "manual", externalId: null, rjCode: null, workKind: "folder", language: "ja",
    creator: null, coverPath: null, audioCount: 0, videoCount: 2, imageCount: 0, hasSubtitles: false,
    lastPlayedAt: null, progress: 0, subtitleFiles: [],
    mediaFiles: ["A", "B"].map(key => ({
      id: id + key, type: "video", path: id + key, relativePath: key + ".mp4", url: "/" + title + key,
    })),
  };
}

async function setupCollection(mobile: boolean, removed = false, mixed = false) {
  vi.stubGlobal("dlsitePlayer", { isMobile: mobile, isTauri: true });
  const previous = comic("51", "末页旧版");
  const newer = comic("51", "末页新版");
  const others = Array.from({ length: 50 }, (_, i) => comic(String(i), "其他作品" + i));
  let history = previous;
  const requests: string[] = [];
  vi.spyOn(api, "invoke").mockImplementation(async (channel, payload) => {
    if (channel === channels.voiceComicGetConfig) return { configured: true, sourceId: "test" } as never;
    if (channel === channels.voiceComicRecentWorks) {
      return [{ ...history, progress: 0.25, lastPlayedAt: "2026-12-31T10:00:00Z" }] as never;
    }
    if (channel !== channels.voiceComicListWorks) throw new Error("Unexpected IPC");
    const request = payload as { mode: string; limit: number; ids: string[] };
    requests.push(request.mode);
    if (request.mode === "page") return { items: others.slice(0, request.limit), nextCursor: "more" } as never;
    if (request.mode === "index") {
      if (!removed) history = newer;
      return (removed ? others : [...others, newer]) as never;
    }
    if (request.mode === "selection") return (!removed && request.ids.includes(newer.id) ? [newer] : []) as never;
    throw new Error("Unexpected query");
  });
  const client = new QueryClient();
  const wrapper = ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result, rerender } = renderHook(({ collectionIds }) => useVoiceComicLibrary({
    enabled: true, batchSize: 12, showCatalog: false, showConnection: false,
    showRecent: !collectionIds.length, collectionIds,
  }), { wrapper, initialProps: { collectionIds: mixed ? [previous.id, others[8].id] : [previous.id] } });
  await waitFor(() => {
    expect(result.current.recentWorks[0]?.title).toBe("末页旧版");
    expect(client.isFetching()).toBe(0);
  });
  return { result, requests, showRecent: () => rerender({ collectionIds: [] }), previous, newer };
}

it.each([false, true])("已播放漫画进入列表沿用历史，手动刷新才更新末页的版本（移动端 %s）", async mobile => {
  const { result, requests, showRecent, newer } = await setupCollection(mobile);
  expect(requests).toEqual(mobile ? [] : ["page"]);
  await act(async () => { await result.current.refreshCollection(); });
  await waitFor(() => expect(result.current.libraryWorks.find(work => work.id === newer.id)?.title).toBe("末页新版"));
  expect(requests.slice(mobile ? 0 : 1)).toEqual(["index", "selection"]);
  showRecent();
  await waitFor(() => expect(result.current.recentWorks[0]).toMatchObject({
    title: "末页新版", progress: 0.25, mediaFiles: newer.mediaFiles,
  }));
});

it("在线刷新确认成员已移除时保留列表记录和本机历史", async () => {
  const { result, showRecent, previous } = await setupCollection(true, true);
  await act(async () => { await result.current.refreshCollection(); });
  await waitFor(() => expect(result.current.collectionMessage).toContain("不在当前资料库"));
  expect(result.current.libraryWorks.some(work => work.id === previous.id)).toBe(false);
  expect(result.current.recentWorks.some(work => work.id === previous.id)).toBe(false);
  showRecent();
  await waitFor(() => expect(result.current.recentWorks[0]?.title).toBe("末页旧版"));
});

it("移动端离线刷新有历史的播放列表只读本机，不丢条目", async () => {
  const { result, requests } = await setupCollection(true);
  act(() => onlineManager.setOnline(false));
  await act(async () => { await result.current.refreshCollection(); });
  expect(result.current.recentWorks[0]?.title).toBe("末页旧版");
  expect(requests).toEqual([]);
});

it.each([false, true])("离线混合列表不误报未播放的作品已移除，重连后自动补齐（移动端 %s）", async mobile => {
  onlineManager.setOnline(false);
  const { result, requests } = await setupCollection(mobile, false, true);
  expect(requests).toEqual([]);
  expect(result.current.collectionMessage).toContain("1 部音声漫画暂时无法读取");
  expect(result.current.recentWorks[0]?.title).toBe("末页旧版");
  act(() => onlineManager.setOnline(true));
  await waitFor(() => expect(result.current.collectionMessage).toBeNull());
  expect(result.current.libraryWorks[8]?.title).toBe("其他作品8");
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function setupHistory() {
  const client = new QueryClient();
  const wrapper = ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const work = comic("1", "测试作品");
  let sourceId = "test";
  const writes: Array<ReturnType<typeof deferred<{ lastPlayedAt: string }>>> = [];
  let nextRead: ReturnType<typeof deferred<LibraryWorkSummary[]>> | undefined;
  vi.spyOn(api, "invoke").mockImplementation(async channel => {
    if (channel === channels.voiceComicGetConfig) return { configured: true, sourceId } as never;
    if (channel === channels.voiceComicListWorks) {
      return { items: [{ ...work, id: work.id.replace("test", sourceId) }], nextCursor: null } as never;
    }
    if (channel === channels.voiceComicRecentWorks) return (nextRead ? await nextRead.promise : []) as never;
    if (channel === channels.voiceComicSetup) {
      sourceId = "second";
      return { connection: { configured: true, serviceUrl: "https://second.test" } } as never;
    }
    if (channel === channels.voiceComicRememberWork) {
      const write = deferred<{ lastPlayedAt: string }>();
      writes.push(write);
      return await write.promise as never;
    }
    throw new Error("Unexpected IPC");
  });
  const { result } = renderHook(() => useVoiceComicLibrary({
    enabled: true, batchSize: 12, showCatalog: false, showRecent: true, showConnection: false,
  }), { wrapper });
  await waitFor(() => expect(result.current.libraryWorks[0]?.id).toBe(work.id));
  const remember = (edition: number) => result.current.remember(work, work.mediaFiles[edition].id!);
  const complete = async (index: number, request: Promise<void>) => {
    await act(async () => {
      writes[index].resolve({ lastPlayedAt: `2026-12-31T10:00:0${index}Z` });
      await request;
    });
  };
  const history = () => client.getQueryData<LibraryWorkSummary[]>(["voice-comic", "desktop-recent"]);
  const holdRead = () => {
    nextRead = deferred<LibraryWorkSummary[]>();
    const read = result.current.refreshRecent();
    return async (rows: LibraryWorkSummary[]) => act(async () => { nextRead!.resolve(rows); await read; });
  };
  return { result, remember, complete, history, holdRead, work };
}

it("切换漫画来源后不接受旧来源迟到的播放回执", async () => {
  const { result, remember, complete, history } = await setupHistory();
  const first = remember(0);
  await act(async () => { await result.current.setup({ serviceUrl: "https://second.test" }); });
  await waitFor(() => expect(result.current.libraryWorks[0]?.id).toContain("second"));
  await complete(0, first);
  expect(history()).toEqual([]);
});

it("同一作品的两次播放回执乱序时保留最新版本", async () => {
  const { remember, complete, history, work } = await setupHistory();
  const first = remember(0);
  const second = remember(1);
  await complete(1, second);
  await complete(0, first);
  expect(history()?.[0]).toMatchObject({
    lastPlayedAt: "2026-12-31T10:00:01Z", metadataJson: { voiceComicLastPlayedMediaId: work.mediaFiles[1].id },
  });
});

it("旧历史读取返回时保留已确认的新播放及进度，也接收其他作品", async () => {
  const { result, remember, complete, history, holdRead, work } = await setupHistory();
  const finish = holdRead();
  await complete(0, remember(0));
  act(() => result.current.updateRecentProgress(work.id, work.mediaFiles[0].path, 4000, 10000));
  const other = comic("2", "另一作品");
  await finish([other]);
  expect(history()?.map(row => row.id)).toEqual([work.id, other.id]);
  expect(history()?.[0].progress).toBe(0.4);

  const refresh = holdRead();
  act(() => result.current.updateRecentProgress(work.id, work.mediaFiles[0].path, 5000, 10000));
  await refresh([{ ...work, progress: 0.4 }, { ...other, title: "另一作品已更新" }]);
  expect(history()?.[0].progress).toBe(0.5);
  expect(history()?.[1].title).toBe("另一作品已更新");
});

it("播放回执晚于暂停时，保留对应视频的最新进度", async () => {
  const { result, remember, complete, history, work } = await setupHistory();
  const first = remember(0);
  act(() => result.current.updateRecentProgress(work.id, work.mediaFiles[0].path, 4000, 10000));
  await complete(0, first);
  expect(history()?.[0].progress).toBe(0.4);

  const second = remember(1);
  act(() => {
    result.current.updateRecentProgress(work.id, work.mediaFiles[1].path, 5500, 10000);
    result.current.updateRecentProgress(work.id, work.mediaFiles[0].path, 9000, 10000);
  });
  await complete(1, second);
  expect(history()?.[0]).toMatchObject({
    progress: 0.55, metadataJson: { voiceComicLastPlayedMediaId: work.mediaFiles[1].id, voiceComicLastPositionMs: 5500 },
  });
});
