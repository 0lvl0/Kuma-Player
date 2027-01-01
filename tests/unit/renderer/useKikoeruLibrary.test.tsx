import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import type { KikoeruTrackResult, KikoeruWorksPage, KikoeruWorksPageParams } from "../../../src/shared/kikoeru";
import type { LibraryRootSummary, LibraryWorkSummary } from "../../../src/shared/types";
import { api } from "../../../src/renderer/api/client";
import { isKikoeruAuthRequired, useKikoeruLibrary } from "../../../src/renderer/hooks/useKikoeruLibrary";

const root: LibraryRootSummary = {
  id: 701,
  type: "kikoeru",
  path: "http://current-kikoeru.test:8888",
  name: "Current NAS",
  workDirectoryDepth: 1,
  status: "available",
  lastScannedAt: null,
  lastSeenAt: null,
  lastError: null,
  workCount: 1,
};
const work: LibraryWorkSummary = {
  id: "kikoeru:root-701:100001",
  sourceType: "kikoeru",
  externalId: "RJ01000001",
  rjCode: "RJ01000001",
  workKind: "folder",
  language: "ja",
  creator: null,
  title: "刷新目录作品",
  coverPath: null,
  rootPaths: [root.path],
  audioCount: 1,
  imageCount: 0,
  videoCount: 0,
  hasSubtitles: false,
  progress: 0,
  mediaFiles: [],
  subtitleFiles: [],
  metadataJson: { kikoeruWorkId: "100001" },
};
const tracksKey = ["kikoeru", root.id, root.path, "tracks", "100001"];
const clients: QueryClient[] = [];

function tracks(filename: string): KikoeruTrackResult {
  return {
    mediaFiles: [{
      id: `kikoeru:root-701:media:${filename}`,
      type: "audio",
      path: `${root.path}/api/media/${filename}`,
      relativePath: filename,
      url: `${root.path}/api/media/${filename}`,
    }],
    subtitleFiles: [],
    audioCount: 1,
    imageCount: 0,
    videoCount: 0,
    hasSubtitles: false,
  };
}

function setup(
  onTracks: () => Promise<KikoeruTrackResult>,
  cached?: KikoeruTrackResult,
) {
  const invoke = vi.spyOn(api, "invoke").mockImplementation(async (channel) => {
    if (channel === channels.kikoeruAccounts) return [] as never;
    if (channel === channels.kikoeruConnect) return { root } as never;
    if (channel === channels.kikoeruGetTracks) return await onTracks() as never;
    if (channel === channels.kikoeruGetWork) return work as never;
    if (channel === channels.kikoeruListWorks) {
      return { items: [work], currentPage: 1, pageSize: 50, totalCount: 1, totalPages: 1 } as never;
    }
    throw new Error(`Unexpected IPC: ${channel}`);
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity, refetchOnWindowFocus: false } },
  });
  clients.push(client);
  if (cached) client.setQueryData(tracksKey, cached);
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const initialProps: { root: LibraryRootSummary; subtitleFilter: "all" | "with"; page?: number } = {
    root, subtitleFilter: "all",
  };
  const hook = renderHook((props) => useKikoeruLibrary({
    root: props.root,
    page: props.page ?? 1,
    searchQuery: "",
    sortMode: "updated",
    subtitleFilter: props.subtitleFilter,
    activeTags: [],
    selectedWork: work,
  }), { wrapper, initialProps });
  return { ...hook, client, invoke };
}

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  vi.restoreAllMocks();
});

type FeedRequest = KikoeruWorksPageParams & { rootId: number; page: number; pageSize: number };
const feedOptions: Parameters<typeof useKikoeruLibrary>[0] = {
  root, page: 1, batchSize: 40, searchQuery: "", sortMode: "updated", subtitleFilter: "all",
  activeTags: [], selectedWork: null,
};
const asmrRoot = { ...root, path: "https://api.asmr-200.com" };
function serverPage(page: number, size: number, total: number): KikoeruWorksPage {
  const start = (page - 1) * size;
  const items = Array.from({ length: Math.min(size, total - start) }, (_, i) => ({
    ...work, id: `work-${start + i}`,
  }));
  return { currentPage: page, totalCount: total, pageSize: size, totalPages: Math.ceil(total / size), items };
}
function setupFeed(load: (params: FeedRequest) => Promise<KikoeruWorksPage>, initialProps = feedOptions) {
  const list = vi.fn(load);
  let username = "A";
  vi.spyOn(api, "invoke").mockImplementation(async (channel, payload) => {
    if (channel === channels.kikoeruListWorks) return await list(payload as FeedRequest) as never;
    if (channel === channels.kikoeruAccounts) {
      return [{ serverUrl: initialProps.root?.path, username, hasSavedPassword: true }] as never;
    }
    if (channel === channels.kikoeruConnect) {
      username = (payload as { username?: string }).username?.trim() ?? username;
      return { root: initialProps.root } as never;
    }
    return [] as never;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  clients.push(client);
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { ...renderHook(useKikoeruLibrary, { wrapper, initialProps }), list, client };
}

it("删除作品时丢弃旧的滚动分页、目录及库存，但保留同库其他作品和其他库的同编号作品", async () => {
  let total = 62;
  const { result, client, list } = setupFeed(async ({ page }) => serverPage(page, 40, total));
  await waitFor(() => expect(result.current.pageData?.totalCount).toBe(62));
  const source = ["kikoeru", root.id, root.path];
  const others = [[...source, "tracks", "99"], ["kikoeru", root.id + 1, asmrRoot.path, "tracks", "100001"],
    [...source, "inventory", "RJ100002", true, 0]];
  const retire = [tracksKey, [...source, "work", "100001"], [...source, "inventory", "RJ100001", true, 0],
    [...source, "works", "scroll", 40, "old-filter"], [...source, "tags"]];
  for (const key of [...retire, ...others]) client.setQueryData(key, ["kept"]);
  total = 61;
  act(() => { expect(result.current.forgetDeletedWork("100001", "RJ100001")).toBe(true); });
  await waitFor(() => expect(result.current.pageData?.totalCount).toBe(61));
  expect(list).toHaveBeenCalledTimes(2);
  for (const key of retire) expect(client.getQueryData(key)).toBeUndefined();
  for (const key of others) expect(client.getQueryData(key)).toEqual(["kept"]);
});

it("切换服务器后到达的删除结果不重置新的列表", async () => {
  const { result, list, rerender } = setupFeed(async () => serverPage(1, 40, 2));
  await waitFor(() => expect(result.current.pageData?.totalCount).toBe(2));
  const done = result.current.forgetDeletedWork;
  rerender({ ...feedOptions, root: { ...root, id: root.id + 1, path: "https://other.invalid" } });
  await waitFor(() => expect(result.current.pageData?.totalCount).toBe(2));
  act(() => { expect(done("100001", "RJ100001")).toBe(false); });
  expect(list).toHaveBeenCalledTimes(2);
});

it("移除连接后迟到的账号结果不能重新出现，目录缓存只清理对应来源", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  const other = { serverUrl: asmrRoot.path, username: "listener", hasSavedPassword: true };
  const original = [{ serverUrl: root.path, username: "a", hasSavedPassword: true }, other];
  const accountsKey = ["kikoeru-accounts"];
  const otherTracks = ["kikoeru", 980, asmrRoot.path, "tracks", "99"];
  client.setQueryData(accountsKey, original);
  client.setQueryData(otherTracks, ["preserve"]);
  client.setQueryData(tracksKey, tracks("first.mp3"));
  let reads = 0;
  let finish!: (value: typeof original) => void;
  const delayed = new Promise<typeof original>(resolve => { finish = resolve; });
  vi.spyOn(api, "invoke").mockImplementation(async channel => {
    if (channel === channels.kikoeruAccounts) return (++reads === 1 ? await delayed : [other]) as never;
    if (channel === channels.kikoeruRemoveConnection) return [] as never;
    throw new Error("移除操作不应访问服务器");
  });
  const wrapper = ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const hook = renderHook(useKikoeruLibrary, { wrapper, initialProps: { ...feedOptions, catalogEnabled: false } });
  let pending!: Promise<void>;
  act(() => { pending = client.invalidateQueries({ queryKey: accountsKey }); });
  await waitFor(() => expect(reads).toBe(1));
  await act(async () => { await hook.result.current.removeConnection(root.path); });
  await act(async () => { finish(original); await pending; });
  await waitFor(() => expect(hook.result.current.accounts).toEqual([other]));
  expect(client.getQueryData(tracksKey)).toBeUndefined();
  expect(client.getQueryData(otherTracks)).toEqual(["preserve"]);
});

describe("在线目录授权", () => {
  const denied = new Error("KIKOERU_ERROR:auth_required:需要重新登录");
  it.each([root, asmrRoot])("明确失去授权会清空同一来源并暂停自动读取，重新登录后恢复 %o", async source => {
    let expired = false;
    const initial = { ...feedOptions, root: source };
    const { result, list, client, rerender } = setupFeed(async ({ tagId }) => {
      if (expired) throw denied;
      return serverPage(1, 40, tagId ? 3 : 1);
    }, initial);
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(1));
    rerender({ ...initial, activeTags: [{ id: 8, name: "旅行" }] });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(3));
    const files = ["kikoeru", source.id, source.path, "tracks", "example"];
    const other = ["kikoeru", source.id + 1, "https://other.invalid", "tracks", "example"];
    client.setQueryData(files, tracks("A"));
    client.setQueryData(other, tracks("B"));
    expired = true;
    await act(async () => { await result.current.listQuery.refetch(); });
    await waitFor(() => expect(result.current.authRequired).toBe(true));
    expect(result.current.listQuery.isError).toBe(true);
    expect(result.current.listQuery.isPending).toBe(false);
    expect(result.current.pageData).toBeUndefined();
    expect(result.current.listQuery.data).toBeUndefined();
    expect(result.current.lastListCheck.error).toBe(denied);
    expect(client.getQueryData(files)).toBeUndefined();
    expect(client.getQueryData(other)).toEqual(tracks("B"));
    rerender(initial);
    await act(async () => { await result.current.listQuery.refetch(); });
    expect(result.current.pageData).toBeUndefined();
    expect(list.mock.calls.map(([p]) => p.tagId)).toEqual([undefined, 8, 8]);
    expired = false;
    await act(async () => { await result.current.connect({ serverUrl: source.path, username: "A" }); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(1));
    expect(result.current.authRequired).toBe(false);
    expect(list).toHaveBeenCalledTimes(4);
  });

  it("提前加载的页确认失去授权后，迟到的正常分页不能恢复旧内容", async () => {
    let reply!: (value: KikoeruWorksPage) => void;
    const { result, list } = setupFeed(async ({ page }) => {
      if (page === 2) return new Promise(resolve => { reply = resolve; });
      if (page === 3) throw denied;
      return serverPage(page, 40, 130);
    });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    const feed = result.current.scrollFeed!;
    act(() => { feed.prepare!(2); feed.loadMore(); });
    await waitFor(() => expect(result.current.authRequired).toBe(true));
    expect(result.current.pageData).toBeUndefined();
    await act(async () => { reply(serverPage(2, 40, 130)); feed.prepare!(2); });
    expect(result.current.pageData).toBeUndefined();
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("读取文件被拒绝后清除已显示的详情与文件，不再后台重读", async () => {
    const { result, client, invoke } = setup(async () => { throw denied; }, tracks("旧曲目"));
    await waitFor(() => expect(result.current.detailQuery.data).toBeDefined());
    await act(async () => { await expect(result.current.ensureTracks(work, { force: true })).rejects.toThrow(/重新登录/); });
    await waitFor(() => expect(result.current.authRequired).toBe(true));
    expect(result.current.detailQuery.data).toBeUndefined();
    expect(result.current.selectedTracks).toBeUndefined();
    expect(result.current.pageData).toBeUndefined();
    expect(client.getQueryData(tracksKey)).toBeUndefined();
    const count = invoke.mock.calls.length;
    await expect(result.current.ensureTracks(work)).rejects.toThrow(/重新登录/);
    await client.invalidateQueries({ queryKey: ["kikoeru", root.id] });
    expect(invoke.mock.calls).toHaveLength(count);
  });

  it("只有宿主明确的授权失败才会收起已读目录", () => {
    expect(isKikoeruAuthRequired(denied)).toBe(true);
    expect(isKikoeruAuthRequired(new Error("KIKOERU_ERROR:offline:HTTP 522"))).toBe(false);
    expect(isKikoeruAuthRequired("连接超时，请检查登录状态")).toBe(false);
  });
});

describe("Kikoeru 和 ASMR.ONE 作品滚动加载", () => {
  it("首屏等待时撤回输入或切换筛选，回访沿用同一个请求", async () => {
    let finish!: (value: KikoeruWorksPage) => void;
    const { result, list, rerender } = setupFeed(async ({ tagId }) => tagId ? serverPage(1, 40, 3)
      : new Promise(resolve => { finish = resolve; }));
    await waitFor(() => expect(list).toHaveBeenCalledOnce());
    rerender({ ...feedOptions, searchQuery: "海" });
    rerender(feedOptions);
    expect(list).toHaveBeenCalledOnce();
    rerender({ ...feedOptions, activeTags: [{ id: 8, name: "海边" }] });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(3));
    rerender(feedOptions);
    await act(async () => finish(serverPage(1, 40, 100)));
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    expect(list.mock.calls.map(([r]) => r.tagId)).toEqual([undefined, 8]);
  });

  it.each([false, true])("输入撤回时不重读长列表，筛选回访保留位置及游标，移动端 %s", async mobile => {
    vi.stubGlobal("dlsitePlayer", { isMobile: mobile });
    try {
      const { result, list, rerender } = setupFeed(async ({ page, tagId }) => serverPage(page, 40, tagId ? 3 : 300));
      await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
      for (const length of [80, 120, 160, 200]) {
        act(() => { result.current.scrollFeed!.loadMore(); });
        await waitFor(() => expect(result.current.pageData?.items).toHaveLength(length));
      }
      const feed = result.current.scrollFeed!;
      feed.position!.current = { id: "work-36", top: 3900 };
      const original = result.current.pageData;
      rerender({ ...feedOptions, searchQuery: "海" });
      expect(result.current.pageData).toBe(original);
      expect(result.current.scrollFeed?.pending).toBe("typing");
      rerender(feedOptions);
      expect(result.current.pageData).toBe(original);
      expect(result.current.scrollFeed?.resetKey).toBe(feed.resetKey);
      rerender({ ...feedOptions, activeTags: [{ id: 5, name: "海边" }] });
      await waitFor(() => expect(result.current.pageData?.items).toHaveLength(3));
      rerender(feedOptions);
      expect(result.current.pageData).toBe(original);
      expect(result.current.scrollFeed?.position?.current).toEqual({ id: "work-36", top: 3900 });
      act(() => { result.current.scrollFeed!.loadMore(); });
      await waitFor(() => expect(result.current.pageData?.items).toHaveLength(240));
      expect(list.mock.calls.map(([p]) => p.page)).toEqual([1, 2, 3, 4, 5, 1, 6]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([root, asmrRoot])("切库后回来，复用正在读取的页和已完成的后页 %o", async source => {
    let finish!: (value: KikoeruWorksPage) => void;
    const initial = { ...feedOptions, root: source };
    const { result, list, rerender } = setupFeed(async ({ page }) => page === 2
      ? new Promise(resolve => { finish = resolve; }) : serverPage(page, 40, 112), initial);
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    const feed = result.current.scrollFeed!;
    act(() => { feed.prepare!(2); feed.loadMore(); });
    rerender({ ...initial, catalogEnabled: false });
    expect(result.current.scrollFeed?.loading).toBe(false);
    rerender(initial);
    act(() => { result.current.scrollFeed!.prepare!(2); result.current.scrollFeed!.loadMore(); });
    expect(list.mock.calls.map(([p]) => p.page)).toEqual([1, 2, 3]);
    await act(async () => finish(serverPage(2, 40, 112)));
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(80));
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(112));
    expect(result.current.pageData?.items).toEqual(serverPage(1, 112, 112).items);
    expect(list).toHaveBeenCalledTimes(3);
  });

  it.each([root, asmrRoot])("后台校验期间可继续追加，首屏顺序未变时只更新作品信息 %o", async source => {
    const initial = { ...feedOptions, root: source };
    let finish!: (value: KikoeruWorksPage) => void;
    let checking = false;
    const { result, list, rerender } = setupFeed(async ({ page }) => checking && page === 1
      ? new Promise(resolve => { finish = resolve; }) : serverPage(page, 40, 163), initial);
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    const feed = result.current.scrollFeed!;
    act(() => { feed.prepare!(2); feed.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(80));
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    rerender({ ...initial, searchQuery: "海" });
    rerender(initial);
    expect(list).toHaveBeenCalledTimes(3);
    checking = true;
    rerender({ ...initial, catalogEnabled: false });
    rerender(initial);
    await waitFor(() => expect(result.current.listQuery.isFetching).toBe(true));
    expect(result.current.scrollFeed?.loading).toBe(false);
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(120));
    const changed = serverPage(1, 40, 163);
    changed.items[0].title = "资料更新";
    await act(async () => finish(changed));
    await waitFor(() => expect(result.current.listQuery.isFetching).toBe(false));
    expect(result.current.pageData?.items).toHaveLength(120);
    expect(result.current.pageData?.items[0].title).toBe("资料更新");
    expect(result.current.scrollFeed?.resetKey).toBe(feed.resetKey);
    expect(result.current.scrollFeed?.acceptUpdate).toBeUndefined();
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(160));
    expect(list.mock.calls.map(([p]) => p.page)).toEqual([1, 2, 3, 1, 4]);
    clock.mockRestore();
  });

  it("后台检查发现新作品时保住当前位置，点查看更新才应用已到达的列表", async () => {
    let changed = false;
    const { result, list, rerender } = setupFeed(async ({ page }) => {
      const data = serverPage(page, 40, 120);
      if (changed) data.items[0].id = "new";
      return data;
    });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    const feed = result.current.scrollFeed!;
    act(() => { feed.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(80));
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    changed = true;
    rerender({ ...feedOptions, catalogEnabled: false });
    rerender(feedOptions);
    await waitFor(() => expect(result.current.scrollFeed?.acceptUpdate).toBeTypeOf("function"));
    expect(result.current.scrollFeed?.resetKey).toBe(feed.resetKey);
    expect(result.current.pageData?.items).toHaveLength(80);
    expect(result.current.pageData?.items[0].id).toBe("work-0");
    act(() => result.current.scrollFeed!.acceptUpdate!());
    await waitFor(() => expect(result.current.pageData?.items[0].id).toBe("new"));
    expect(result.current.scrollFeed?.resetKey).not.toBe(feed.resetKey);
    expect(result.current.scrollFeed?.acceptUpdate).toBeUndefined();
    expect(list.mock.calls.map(([p]) => p.page)).toEqual([1, 2, 1]);
    clock.mockRestore();
  });

  it.each([root, asmrRoot])("短时切换筛选再返回复用已读批次，继续从未读页追加 %o", async source => {
    const initial = { ...feedOptions, root: source };
    const { result, list, rerender } = setupFeed(async ({ page, tagId }) =>
      serverPage(page, 40, tagId ? 2 : 120), initial);
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(80));
    rerender({ ...initial, activeTags: [{ id: 5, name: "海边" }] });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(2));
    rerender(initial);
    expect(result.current.pageData?.items).toHaveLength(80);
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(120));
    expect(list.mock.calls.map(([p]) => p.page)).toEqual([1, 2, 1, 3]);
    await act(async () => { await result.current.listQuery.refetch(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    expect(list).toHaveBeenCalledTimes(5);
  });

  it("多次切换筛选后复用近期结果，切换来源后不复用旧结果", async () => {
    const { result, list, rerender } = setupFeed(async ({ tagId }) => serverPage(1, 40, tagId ?? 1));
    const visit = async (id: number, source = root) => {
      rerender({ ...feedOptions, root: source, activeTags: [{ id, name: String(id) }] });
      await waitFor(() => expect(result.current.pageData?.items).toHaveLength(id));
    };
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(1));
    for (const id of [2, 3, 4, 2, 5, 2, 3]) await visit(id);
    expect(list.mock.calls.map(([p]) => p.tagId)).toEqual([undefined, 2, 3, 4, 5]);
    await visit(3, asmrRoot);
    await visit(3);
    expect(list).toHaveBeenCalledTimes(7);
  });

  it("卸下大目录时不给历史筛选保留全部作品", async () => {
    const { result, list, rerender } = setupFeed(async ({ tagId }) => serverPage(1, 3000, tagId ? 1 : 3000));
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    rerender({ ...feedOptions, activeTags: [{ id: 1, name: "标签" }] });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(1));
    rerender(feedOptions);
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("离开后才返回的超大首屏也受内存预算限制", async () => {
    let finish!: (page: KikoeruWorksPage) => void;
    let first = true;
    const { result, list, rerender } = setupFeed(async ({ tagId }) => {
      if (tagId) return serverPage(1, 40, 2);
      if (!first) return serverPage(1, 40, 40);
      first = false;
      return new Promise(resolve => { finish = resolve; });
    });
    await waitFor(() => expect(list).toHaveBeenCalledOnce());
    rerender({ ...feedOptions, activeTags: [{ id: 1, name: "标签" }] });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(2));
    await act(async () => finish(serverPage(1, 3000, 3000)));
    rerender(feedOptions);
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    expect(result.current.pageData?.totalCount).toBe(40);
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("换账号时旧账号的在途页与提前准备的后页都不能接入新账号", async () => {
    let finish!: (page: KikoeruWorksPage) => void;
    let account = "A";
    const { result, list } = setupFeed(async ({ page }) => {
      if (page === 2 && account === "A") return new Promise(resolve => { finish = resolve; });
      const data = serverPage(page, 40, 111);
      data.items.forEach(item => { item.title = account; });
      return data;
    });
    await waitFor(() => expect(result.current.pageData?.items[0].title).toBe("A"));
    const old = result.current.scrollFeed!;
    act(() => { old.prepare!(2); old.loadMore(); });
    account = "B";
    await act(async () => { await result.current.connect({ serverUrl: root.path, username: account }); });
    await waitFor(() => expect(result.current.pageData?.items[0].title).toBe("B"));
    act(() => { result.current.scrollFeed!.prepare!(2); result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(80));
    await act(async () => { finish(serverPage(2, 40, 111)); old.loadMore(); });
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(111));
    expect(result.current.pageData?.items.every(item => item.title === "B")).toBe(true);
    expect(list.mock.calls.map(([p]) => p.page)).toEqual([1, 2, 3, 1, 2, 3]);
  });

  it("同一来源重连后不显示其他账号之前缓存的筛选结果", async () => {
    let username = "A";
    const { result, list, rerender } = setupFeed(async ({ tagId }) => {
      const data = serverPage(1, 40, tagId ? 2 : 1);
      data.items.forEach(item => { item.title = username; });
      return data;
    });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(1));
    rerender({ ...feedOptions, activeTags: [{ id: 7, name: "标签" }] });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(2));
    username = "B";
    await act(async () => { await result.current.connect({ serverUrl: root.path, username }); });
    await waitFor(() => expect(result.current.pageData?.items[0].title).toBe("B"));
    rerender(feedOptions);
    // Only the new account's visible cards may be retained during the transition.
    expect(result.current.scrollFeed?.pending).toBe("filter");
    expect(result.current.pageData?.items.map(item => item.title)).toEqual(["B", "B"]);
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(1));
    expect(result.current.pageData?.items[0].title).toBe("B");
    expect(list.mock.calls.map(([p]) => p.tagId)).toEqual([undefined, 7, 7, undefined]);
  });

  it.each([false, true])("同地址换账号后，新目录等待或失败时均不显示旧目录，移动端 %s", async mobile => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: mobile });
    try {
      let fail!: (reason: Error) => void;
      const pending = new Promise<KikoeruWorksPage>((_, reject) => { fail = reject; });
      let switched = false;
      const { result, rerender } = setupFeed(async () => switched ? pending : serverPage(1, 40, 3));
      await waitFor(() => expect(result.current.pageData?.items).toHaveLength(3));
      if (mobile) rerender({ ...feedOptions, catalogEnabled: false });
      switched = true;
      await act(async () => { await result.current.connect({ serverUrl: root.path, username: "B" }); });
      if (mobile) rerender(feedOptions);
      await waitFor(() => expect(result.current.listQuery.isFetching).toBe(true));
      expect(result.current.pageData).toBeUndefined();
      await act(async () => fail(new Error("offline")));
      await waitFor(() => expect(result.current.listQuery.isError).toBe(true));
      expect(result.current.pageData).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("换账号时旧账号的首屏仍在请求，迟到的结果不能替换新目录", async () => {
    let finish!: (page: KikoeruWorksPage) => void;
    const pending = new Promise<KikoeruWorksPage>(resolve => { finish = resolve; });
    let switched = false;
    const { result, list } = setupFeed(async () => switched ? serverPage(1, 40, 2) : pending);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    switched = true;
    await act(async () => { await result.current.connect({ serverUrl: root.path, username: "B" }); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(2));
    await act(async () => finish(serverPage(1, 40, 5)));
    expect(result.current.pageData?.items).toHaveLength(2);
  });

  it.each([undefined, " A "])("同一账号重连后刷新失败仍保留可读目录，用户名 %s", async username => {
    let reconnected = false;
    const { result } = setupFeed(async () => {
      if (reconnected) throw new Error("offline");
      return serverPage(1, 40, 3);
    });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(3));
    reconnected = true;
    await act(async () => { await result.current.connect({ serverUrl: root.path, username }); });
    await waitFor(() => expect(result.current.listQuery.isError).toBe(true));
    expect(result.current.pageData?.items).toHaveLength(3);
  });

  it("移动端收到内存警告后保留当前页面，释放闲置筛选", async () => {
    vi.stubGlobal("dlsitePlayer", { isMobile: true });
    try {
      const { result, list, rerender } = setupFeed(async ({ tagId }) => serverPage(1, 40, tagId ? 2 : 1));
      await waitFor(() => expect(result.current.pageData?.items).toHaveLength(1));
      const tagged = { ...feedOptions, activeTags: [{ id: 1, name: "标签" }] };
      rerender(tagged);
      await waitFor(() => expect(result.current.pageData?.items).toHaveLength(2));
      rerender(feedOptions);
      expect(result.current.pageData?.items).toHaveLength(1);
      window.dispatchEvent(new CustomEvent("kuma:audio-session", { detail: "memory-warning" }));
      expect(result.current.pageData?.items).toHaveLength(1);
      rerender(tagged);
      await waitFor(() => expect(result.current.pageData?.items).toHaveLength(2));
      expect(list.mock.calls.map(([p]) => p.tagId)).toEqual([undefined, 1, 1]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("内存告警保留当前等候的分页，回收已隐藏目录的预读内容", async () => {
    vi.stubGlobal("dlsitePlayer", { isMobile: true });
    try {
      const { result, list, rerender } = setupFeed(async ({ page }) => serverPage(page, 40, 180));
      await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
      const warn = () => window.dispatchEvent(new CustomEvent("kuma:audio-session", { detail: "memory-warning" }));
      act(() => { result.current.scrollFeed!.prepare!(2); warn(); result.current.scrollFeed!.loadMore(); });
      await waitFor(() => expect(result.current.pageData?.items).toHaveLength(80));
      expect(list.mock.calls.map(([p]) => p.page)).toEqual([1, 2, 3]);
      rerender({ ...feedOptions, catalogEnabled: false });
      warn();
      rerender(feedOptions);
      expect(result.current.pageData?.items).toHaveLength(80);
      act(() => { result.current.scrollFeed!.loadMore(); });
      await waitFor(() => expect(result.current.pageData?.items).toHaveLength(120));
      expect(list.mock.calls.map(([p]) => p.page)).toEqual([1, 2, 3, 3]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("收到内存告警时只收回已离开的超大目录，直到回访才重新读取", async () => {
    vi.stubGlobal("dlsitePlayer", { isMobile: true });
    try {
      const { result, list, rerender } = setupFeed(async () => serverPage(1, 1500, 1500));
      const warn = () => window.dispatchEvent(new CustomEvent("kuma:audio-session", { detail: "memory-warning" }));
      await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
      warn();
      expect(result.current.pageData?.items).toHaveLength(40);
      rerender({ ...feedOptions, catalogEnabled: false });
      expect(result.current.pageData?.items).toHaveLength(40);
      act(() => { warn(); });
      await waitFor(() => expect(result.current.pageData).toBeUndefined());
      expect(list).toHaveBeenCalledOnce();
      rerender(feedOptions);
      await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([root, asmrRoot])("提前准备的后页先返回时仍按顺序追加，不重复请求 %o", async source => {
    let finish!: (page: KikoeruWorksPage) => void;
    const { result, list } = setupFeed(async ({ page }) => page === 2
      ? new Promise(resolve => { finish = resolve; }) : serverPage(page, 40, 155), { ...feedOptions, root: source });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    const feed = result.current.scrollFeed!;
    act(() => { feed.prepare!(1); feed.prepare!(2); feed.prepare!(2); });
    expect(list.mock.calls.map(([p]) => p.page)).toEqual([1, 2, 3]);
    expect(result.current.scrollFeed!.loading).toBe(false);
    expect(result.current.pageData?.items).toHaveLength(40);
    act(() => { feed.loadMore(); feed.loadMore(); });
    expect(result.current.scrollFeed!.loading).toBe(true);
    await act(async () => { finish(serverPage(2, 40, 155)); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(80));
    act(() => { result.current.scrollFeed!.prepare!(2); result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(120));
    act(() => { result.current.scrollFeed!.prepare!(2); result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toEqual(serverPage(1, 155, 155).items));
    expect(list.mock.calls.map(([p]) => p.page)).toEqual([1, 2, 3, 4]);
    expect(result.current.scrollFeed?.hasMore).toBe(false);
  });

  it("预取失败不影响现有列表，重试只补缺页，保留已到达的后页", async () => {
    let failures = 2;
    const { result, list } = setupFeed(async ({ page }) => {
      if (page === 2 && failures-- > 0) throw Error("offline");
      return serverPage(page, 40, 93);
    });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    await act(async () => { result.current.scrollFeed!.prepare!(2); });
    expect(result.current.scrollFeed?.error).toBeNull();
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.scrollFeed?.error).toContain("重试"));
    expect(result.current.pageData?.items).toHaveLength(40);
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(80));
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toEqual(serverPage(1, 93, 93).items));
    expect(list.mock.calls.map(([p]) => p.page)).toEqual([1, 2, 3, 2, 2]);
  });

  it("切换标签后丢弃预取的旧页和迟到响应", async () => {
    let reply!: (page: KikoeruWorksPage) => void;
    const { result, list, rerender } = setupFeed(async ({ page, tagId }) => {
      if (page === 2 && !tagId) return new Promise(resolve => { reply = resolve; });
      const data = serverPage(page, 40, 103);
      if (tagId) data.items.forEach(item => { item.id = "filtered-" + item.id; });
      return data;
    });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    const old = result.current.scrollFeed!;
    act(() => { old.prepare!(2); });
    rerender({ ...feedOptions, activeTags: [{ id: 8, name: "海边" }] });
    await waitFor(() => expect(result.current.pageData?.items[0].id).toBe("filtered-work-0"));
    await act(async () => { reply(serverPage(2, 40, 103)); old.prepare!(2); });
    act(() => { result.current.scrollFeed!.prepare!(2); result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(80));
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(103));
    expect(result.current.pageData!.items.every(w => w.id.startsWith("filtered-"))).toBe(true);
    expect(list.mock.calls.map(([p]) => p.page)).toEqual([1, 2, 3, 1, 2, 3]);
  });

  it.each([[root, 50], [asmrRoot, 20]] as const)("将 %o 的固定 %i 条服务端分页拼成每批 40 部，无漏项或重复", async (source, size) => {
    const { result, list } = setupFeed(async ({ page }) => serverPage(page, size, 93),
      { ...feedOptions, root: source });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    const key = result.current.scrollFeed!.resetKey;
    for (const count of [80, 93]) {
      expect(result.current.scrollFeed?.hasMore).toBe(true);
      act(() => { result.current.scrollFeed!.loadMore(); });
      await waitFor(() => expect(result.current.pageData?.items).toHaveLength(count));
      expect(result.current.scrollFeed?.resetKey).toBe(key);
      expect(result.current.listQuery.data?.items).toEqual(serverPage(1, count, count).items);
    }
    expect(result.current.scrollFeed?.hasMore).toBe(false);
    expect(list.mock.calls.map(([request]) => [request.page, request.pageSize]))
      .toEqual(Array.from({ length: Math.ceil(93 / size) }, (_, i) => [i + 1, 40]));
  });

  it("上一页多出的作品先接到列表，后续请求完成后按设置补齐并去重", async () => {
    let reply!: (value: KikoeruWorksPage) => void;
    const { result, list } = setupFeed(async ({ page }) => {
      if (page === 2) return new Promise(resolve => { reply = resolve; });
      return serverPage(page, 50, 99);
    });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    const updated = result.current.listQuery.dataUpdatedAt;
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(50));
    expect(result.current.listQuery.dataUpdatedAt).toBe(updated);
    expect(result.current.scrollFeed?.loading).toBe(true);
    const next = serverPage(2, 50, 99);
    next.items.unshift(serverPage(1, 50, 99).items[49]);
    await act(async () => { reply(next); });
    await waitFor(() => expect(result.current.pageData?.items).toEqual(serverPage(1, 80, 99).items));
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(99));
    expect(list).toHaveBeenCalledTimes(2);
    expect(result.current.scrollFeed?.hasMore).toBe(false);
  });

  it("按作品 ID 去重，遇重复页停止，并按新的批量设置从头加载", async () => {
    const { result, rerender, list } = setupFeed(async ({ page, pageSize }) => {
      const response = serverPage(Math.min(page, 2), pageSize, 300);
      if (page > 1) response.items[0] = serverPage(1, pageSize, 300).items[0];
      return response;
    });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.scrollFeed?.hasMore).toBe(false));
    expect(result.current.pageData?.items).toHaveLength(79);
    expect(new Set(result.current.pageData?.items.map(item => item.id)).size).toBe(79);
    expect(list).toHaveBeenCalledTimes(3);
    rerender({ ...feedOptions, batchSize: 12, page: 9 });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(12));
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1, pageSize: 12 }));
  });

  it.each([root, asmrRoot])("每页 20 部时先显示首屏，自动补齐失败后保留 20 部，重试补至 40 %o", async source => {
    let fail!: (error: Error) => void;
    let slow = true;
    const { result, list } = setupFeed(async ({ page }) => {
      if (page === 2 && slow) return new Promise((_, reject) => { fail = reject; });
      return serverPage(page, 20, 63);
    }, { ...feedOptions, root: source });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(20));
    expect(result.current.scrollFeed?.loading).toBe(true);
    expect(list.mock.calls.map(([p]) => p.page)).toEqual([1, 2]);
    const key = result.current.scrollFeed!.resetKey;
    await act(async () => { fail(new Error("KIKOERU_ERROR:offline:HTTP 522")); });
    await waitFor(() => expect(result.current.scrollFeed?.error).toContain(source === asmrRoot ? "HTTP 522" : "重试"));
    expect(result.current.listQuery.isSuccess).toBe(true);
    expect(result.current.pageData?.items).toHaveLength(20);
    expect(list).toHaveBeenCalledTimes(2);
    slow = false;
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    expect(result.current.scrollFeed?.resetKey).toBe(key);
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toEqual(serverPage(1, 63, 63).items));
    expect(list.mock.calls.map(([p]) => p.page)).toEqual([1, 2, 2, 3, 4]);
  });

  it("ASMR.ONE 标签请求遇 522 不自动重复等待，手动重试仍按原标签和排序查询", async () => {
    let failed = true;
    const { result, list } = setupFeed(async () => {
      if (failed) throw new Error("KIKOERU_ERROR:offline:HTTP 522");
      return serverPage(1, 20, 7);
    }, { ...feedOptions, root: asmrRoot, activeTags: [{ id: 70, name: "示例标签" }] });
    await waitFor(() => expect(result.current.listQuery.isError).toBe(true));
    expect(list).toHaveBeenCalledTimes(1);
    failed = false;
    await act(async () => { await result.current.listQuery.refetch(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(7));
    expect(list).toHaveBeenCalledTimes(2);
    for (const [params] of list.mock.calls) {
      expect(params).toMatchObject({ tagId: 70, page: 1, pageSize: 40, sort: "updated", order: "desc", subtitle: "all" });
    }
  });

  it("预载的前半批立即接入，后半批失败不回退，重试只补剩余页", async () => {
    let fail!: (error: Error) => void;
    let slow = true;
    const { result, list } = setupFeed(async ({ page }) => {
      if (page === 4 && slow) return new Promise((_, reject) => { fail = reject; });
      return serverPage(page, 20, 93);
    }, { ...feedOptions, root: asmrRoot });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    const key = result.current.scrollFeed!.resetKey;
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(60));
    expect(result.current.scrollFeed?.loading).toBe(true);
    act(() => { result.current.scrollFeed!.loadMore(); });
    expect(list).toHaveBeenCalledTimes(4);
    await act(async () => { fail(new Error("HTTP 522")); });
    await waitFor(() => expect(result.current.scrollFeed?.error).toContain("HTTP 522"));
    expect(result.current.pageData?.items).toHaveLength(60);
    slow = false;
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toEqual(serverPage(1, 80, 93).items));
    expect(result.current.scrollFeed?.resetKey).toBe(key);
    expect(list.mock.calls.map(([p]) => p.page)).toEqual([1, 2, 3, 4, 4]);
  });

  it("追加期间的重复触发共用一次请求，切换源、搜索、排序和标签后忽略旧响应", async () => {
    let reply!: (value: KikoeruWorksPage) => void;
    const { result, list, rerender } = setupFeed(async ({ page, query }) => {
      if (page === 2) return new Promise(resolve => { reply = resolve; });
      return serverPage(page, 40, query ? 3 : 90);
    });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    act(() => {
      result.current.scrollFeed!.loadMore();
      result.current.scrollFeed!.loadMore();
    });
    expect(list).toHaveBeenCalledTimes(2);
    const activeTags = [{ id: 8, name: "海边" }, { id: 2, name: "旅行" }];
    rerender({ ...feedOptions, activeTags });
    await waitFor(() => expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1, tagIds: [2, 8] })));
    rerender({ ...feedOptions, activeTags, searchQuery: "海", root: asmrRoot });
    rerender({ ...feedOptions, activeTags, searchQuery: " 海风 ", sortMode: "rating", subtitleFilter: "with", root: asmrRoot });
    expect(result.current.pageData).toBeUndefined();
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(3));
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({
      page: 1, query: "海风", asmrTagNames: ["旅行", "海边"], sort: "rating", subtitle: "with",
    }));
    await act(async () => { reply(serverPage(2, 40, 90)); });
    expect(list).toHaveBeenCalledTimes(4);
    expect(result.current.pageData?.items).toHaveLength(3);
  });

  it("输入搜索词后，旧条件下尚未补足的一批停止请求剩余页面", async () => {
    let reply!: (value: KikoeruWorksPage) => void;
    const { result, list, rerender } = setupFeed(async ({ page, query }) => {
      if (page === 5) return new Promise(resolve => { reply = resolve; });
      return serverPage(page, 10, query ? 1 : 100);
    });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    const oldFeed = result.current.scrollFeed!;
    act(() => { oldFeed.loadMore(); });
    expect(list).toHaveBeenCalledTimes(5);
    rerender({ ...feedOptions, searchQuery: "海风" });
    expect(result.current.scrollFeed?.hasMore).toBe(false);
    await act(async () => {
      oldFeed.loadMore();
      reply(serverPage(5, 10, 100));
    });
    expect(list).toHaveBeenCalledTimes(5);
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(1));
    expect(list.mock.calls.map(([params]) => params.page)).toEqual([1, 2, 3, 4, 5, 1]);
  });

  it("首批失败可重试，追加失败保留作品并重试原页，手动刷新优先于旧追加请求", async () => {
    let offline = true;
    let reply!: (value: KikoeruWorksPage) => void;
    const { result, list } = setupFeed(async ({ page }) => {
      if (offline) throw new Error("离线");
      if (page === 3) return new Promise(resolve => { reply = resolve; });
      return serverPage(page, 40, 90);
    });
    await waitFor(() => expect(result.current.listQuery.isError).toBe(true));
    expect(result.current.pageData).toBeUndefined();
    offline = false;
    await act(async () => { await result.current.listQuery.refetch(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    const initialKey = result.current.scrollFeed!.resetKey;
    offline = true;
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.scrollFeed?.error).toMatch(/重试/));
    expect(result.current.pageData?.items).toHaveLength(40);
    expect(result.current.listQuery.isSuccess).toBe(true);
    offline = false;
    act(() => { result.current.scrollFeed!.loadMore(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(80));
    expect(result.current.scrollFeed?.error).toBeNull();
    act(() => { result.current.scrollFeed!.loadMore(); });
    await act(async () => { await result.current.listQuery.refetch(); });
    await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
    await act(async () => { reply(serverPage(3, 40, 90)); });
    expect(result.current.scrollFeed?.resetKey).not.toBe(initialKey);
    expect(result.current.pageData?.items).toHaveLength(40);
    expect(list.mock.calls.slice(-4).map(([params]) => params.page)).toEqual([2, 2, 3, 1]);
  });
});

describe("useKikoeruLibrary forced directory refresh", () => {
  it("同地址换账号时，旧的文件请求不能沿用新账号的查询结果", async () => {
    let finish!: (value: KikoeruTrackResult) => void;
    const response = new Promise<KikoeruTrackResult>(resolve => { finish = resolve; });
    let switched = false;
    const { result } = setup(async () => switched ? tracks("B.mp3") : response);
    let pending!: Promise<unknown>;
    act(() => { pending = result.current.ensureTracks(work).catch(error => error); });
    await waitFor(() => expect(result.current.tracksQuery.isFetching).toBe(true));
    switched = true;
    await act(async () => { await result.current.connect({ serverUrl: root.path, username: "B" }); });
    await act(async () => { finish(tracks("A.mp3")); });
    expect(await pending).toEqual(expect.objectContaining({ message: "Kikoeru 来源已切换，请重新打开作品。" }));
  });

  it("rejects late tracks after switching sources so they cannot start playback", async () => {
    let finish!: (value: KikoeruTrackResult) => void;
    const response = new Promise<KikoeruTrackResult>((resolve) => { finish = resolve; });
    const { result, rerender } = setup(() => response);
    let pending!: Promise<unknown>;
    act(() => { pending = result.current.ensureTracks(work).catch((error) => error); });
    rerender({ root: { ...root, id: 999, path: "https://api.asmr-200.com" }, subtitleFilter: "all" });
    await act(async () => { finish(tracks("late.mp3")); });
    expect(await pending).toEqual(expect.objectContaining({ message: "Kikoeru 来源已切换，请重新打开作品。" }));
  });

  it("does not show the previous catalog while another server is loading", async () => {
    const { result, invoke, rerender } = setup(async () => tracks("track.mp3"));
    await waitFor(() => expect(result.current.listQuery.data?.items).toEqual([work]));
    invoke.mockImplementation(async (channel) => {
      if (channel === channels.kikoeruListWorks) return new Promise(() => {});
      return null as never;
    });

    rerender({ root: { ...root, id: 999, path: "https://api.asmr-200.com" }, subtitleFilter: "all" });

    expect(result.current.listQuery.data).toBeUndefined();
    expect(result.current.listQuery.isPending).toBe(true);
  });

  it("hides the unfiltered catalog while the subtitle-only request is pending", async () => {
    const { result, invoke, rerender } = setup(async () => tracks("track.mp3"));
    await waitFor(() => expect(result.current.listQuery.data?.items).toEqual([work]));
    expect(work.hasSubtitles).toBe(false);
    let finish!: (value: KikoeruWorksPage) => void;
    const response = new Promise<KikoeruWorksPage>((resolve) => { finish = resolve; });
    invoke.mockImplementation(async (channel) => {
      if (channel === channels.kikoeruListWorks) return await response as never;
      if (channel === channels.kikoeruGetWork) return work as never;
      return [] as never;
    });

    rerender({ root, subtitleFilter: "with" });

    expect(result.current.listQuery.data).toBeUndefined();
    expect(result.current.listQuery.isPending).toBe(true);
    expect(result.current.listQuery.isPlaceholderData).toBe(false);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks,
      expect.objectContaining({ rootId: root.id, page: 1, subtitle: "with" })));
    const subtitledWork = { ...work, id: "kikoeru:root-701:100002", hasSubtitles: true };
    await act(async () => {
      finish({ items: [subtitledWork], currentPage: 1, pageSize: 50, totalCount: 1, totalPages: 1 });
    });
    await waitFor(() => expect(result.current.listQuery.data?.items).toEqual([subtitledWork]));
  });

  it("retains the previous page while loading another page with the same subtitle filter", async () => {
    const { result, invoke, rerender } = setup(async () => tracks("track.mp3"));
    await waitFor(() => expect(result.current.listQuery.data?.items).toEqual([work]));
    let finish!: (value: KikoeruWorksPage) => void;
    const response = new Promise<KikoeruWorksPage>((resolve) => { finish = resolve; });
    invoke.mockImplementation(async (channel) => {
      if (channel === channels.kikoeruListWorks) return await response as never;
      if (channel === channels.kikoeruGetWork) return work as never;
      return [] as never;
    });

    rerender({ root, subtitleFilter: "all", page: 2 });

    expect(result.current.listQuery.data?.items).toEqual([work]);
    expect(result.current.listQuery.isPlaceholderData).toBe(true);
    expect(result.current.listQuery.isFetching).toBe(true);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks,
      expect.objectContaining({ rootId: root.id, page: 2, subtitle: "all" })));
    await act(async () => {
      finish({ items: [], currentPage: 2, pageSize: 50, totalCount: 50, totalPages: 1 });
    });
    await waitFor(() => expect(result.current.listQuery.data?.currentPage).toBe(2));
    expect(result.current.listQuery.isPlaceholderData).toBe(false);
  });

  it("keeps the selected subtitle filter when the ASMR.ONE node changes", async () => {
    const { invoke, rerender } = setup(async () => tracks("track.mp3"));
    for (const path of ["https://api.asmr-200.com", "https://api.asmr-300.com"]) {
      invoke.mockClear();
      rerender({ root: { ...root, path }, subtitleFilter: "with" });
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.kikoeruListWorks,
        expect.objectContaining({ subtitle: "with" })));
    }
  });

  it("requests fresh tracks even when the existing cache is still fresh", async () => {
    const cached = tracks("removed.mp3");
    const fresh = tracks("added.mp3");
    const onTracks = vi.fn(async () => fresh);
    const { result, client, invoke } = setup(onTracks, cached);

    await act(async () => {
      expect(await result.current.ensureTracks(work)).toEqual(cached);
    });
    expect(onTracks).not.toHaveBeenCalled();

    await act(async () => {
      expect(await result.current.ensureTracks(work, { force: true })).toEqual(fresh);
    });
    await waitFor(() => expect(result.current.selectedTracks).toEqual(fresh));
    expect(onTracks).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(channels.kikoeruGetTracks, { rootId: root.id, workId: "100001" });
    expect(client.getQueryData(tracksKey)).toEqual(fresh);
  });

  it("keeps the forced result when an older request for the same work returns last", async () => {
    const old = tracks("old-response.mp3");
    const fresh = tracks("fresh-response.mp3");
    let resolveOld!: (value: KikoeruTrackResult) => void;
    const oldResponse = new Promise<KikoeruTrackResult>((resolve) => { resolveOld = resolve; });
    const onTracks = vi.fn<() => Promise<KikoeruTrackResult>>()
      .mockImplementationOnce(() => oldResponse)
      .mockResolvedValue(fresh);
    const { result, client, invoke } = setup(onTracks);
    let firstOutcome!: Promise<"resolved" | "rejected">;

    act(() => {
      // Attach rejection handling before the forced request cancels this query.
      firstOutcome = result.current.ensureTracks(work).then(() => "resolved" as const, () => "rejected" as const);
    });
    await waitFor(() => expect(onTracks).toHaveBeenCalledTimes(1));
    const firstCall = invoke.mock.calls.findIndex(([channel]) => channel === channels.kikoeruGetTracks);
    const firstIpcResponse = invoke.mock.results[firstCall].value as Promise<KikoeruTrackResult>;

    await act(async () => {
      expect(await result.current.ensureTracks(work, { force: true })).toEqual(fresh);
    });
    expect(await firstOutcome).toBe("rejected");
    expect(onTracks).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(result.current.selectedTracks).toEqual(fresh));

    await act(async () => {
      resolveOld(old);
      await firstIpcResponse;
    });
    expect(client.getQueryData(tracksKey)).toEqual(fresh);
    expect(result.current.selectedTracks).toEqual(fresh);
  });

  it("rejects a legacy work from another server before requesting its tracks", async () => {
    const oldServer = "http://previous-kikoeru.test:8888";
    const legacyWork: LibraryWorkSummary = {
      ...work,
      id: `kikoeru:${encodeURIComponent(oldServer)}:100001`,
      rootPaths: [`kikoeru:${oldServer}`],
    };
    const onTracks = vi.fn(async () => tracks("wrong-server.mp3"));
    const { result, client, invoke } = setup(onTracks);

    await act(async () => {
      await expect(result.current.ensureTracks(legacyWork, { force: true })).rejects.toThrow(/来源|服务器/);
    });
    expect(onTracks).not.toHaveBeenCalled();
    expect(invoke.mock.calls.some(([channel]) => channel === channels.kikoeruGetTracks)).toBe(false);
    expect(result.current.tracksWorkId).toBeNull();
    expect(client.getQueryData(tracksKey)).toBeUndefined();
  });
});

it("ASMR.ONE 每页只有 20 部时，按两批作品数准备并复用在途请求", async () => {
  const {result, list} = setupFeed(async ({page}) => serverPage(page,20,121), {...feedOptions, root:asmrRoot});
  await waitFor(() => expect(result.current.pageData?.items).toHaveLength(40));
  act(() => { result.current.scrollFeed!.prepare!(2); result.current.scrollFeed!.prepare!(2); });
  expect(list.mock.calls.map(([p])=>p.page)).toEqual([1,2,3,4,5,6]);
  act(() => { result.current.scrollFeed!.loadMore(); });
  await waitFor(() => expect(result.current.pageData?.items).toHaveLength(80));
  act(() => { result.current.scrollFeed!.prepare!(2); result.current.scrollFeed!.loadMore(); });
  await waitFor(() => expect(result.current.pageData?.items).toHaveLength(120));
  expect(list.mock.calls.map(([p])=>p.page)).toEqual([1,2,3,4,5,6,7]);
});
