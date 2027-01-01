import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import { AsmrPlaylistsView, type AsmrPlaylistsViewProps } from "../../../src/renderer/components/AsmrPlaylistsView";
import { AsmrPlaylistEditor, asmrPlaylistKey } from "../../../src/renderer/components/AsmrPlaylistEditor";
import { KikoeruLibraryView } from "../../../src/renderer/components/KikoeruLibraryView";
import { gallerySwipeRouter } from "../../../src/renderer/hooks/reelGesture";
import { DesktopPages, MobilePage } from "../../../src/renderer/mobile/MobilePages";
import { useMobileBack } from "../../../src/renderer/mobile/useMobileBack";
import type { AsmrMembershipChange, AsmrPlaylistsSnapshot } from "../../../src/shared/asmrPlaylists";
import type { KikoeruWorksPage } from "../../../src/shared/kikoeru";
import type { LibraryRootSummary, LibraryWorkSummary } from "../../../src/shared/types";

const root: LibraryRootSummary = { id: 3, type: "kikoeru", path: "https://api.asmr-200.com", name: "ASMR.ONE",
  workDirectoryDepth: 1, status: "available", lastScannedAt: null, lastSeenAt: null, lastError: null, workCount: 100 };
const snapshot: AsmrPlaylistsSnapshot = { username: "alice", syncedAt: "2026-11-05T08:00:00.000Z", playlists: [
  { id: "mine", name: "睡前收藏", description: "放松的声音", workCount: 60, owned: true, liked: false },
  { id: "liked", name: "雨声合集", description: null, workCount: 2, owned: false, liked: true },
] };
const work: LibraryWorkSummary = { id: "kikoeru:root-3:12", sourceType: "kikoeru", externalId: "12", rjCode: "RJ000012",
  workKind: "folder", language: "ja", creator: "作者", title: "林间小憩", coverPath: null, audioCount: 1, imageCount: 0,
  videoCount: 0, hasSubtitles: false, progress: 0, mediaFiles: [], subtitleFiles: [], metadataJson: null };

function setup(overrides: Partial<AsmrPlaylistsViewProps> = {},
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })) {
  const props: AsmrPlaylistsViewProps = { root, username: "alice", onLogin: vi.fn(), onConnectAsmr: vi.fn(), onBack: vi.fn(),
    libraryProps: { onOpenDetails: vi.fn(), onContinuePlay: vi.fn() }, ...overrides };
  const renderTree = (next: AsmrPlaylistsViewProps) => <QueryClientProvider client={client}>
    <AsmrPlaylistEditor root={next.root} username={next.username} onLogin={next.onLogin}>
      <AsmrPlaylistsView {...next} />
    </AsmrPlaylistEditor>
  </QueryClientProvider>;
  const result = render(renderTree(props));
  return { ...result, props, client, rerenderProps: (next: Partial<AsmrPlaylistsViewProps>) => result.rerender(renderTree({ ...props, ...next })) };
}

function playlistPage(page: number, pageSize: number, totalCount: number, start = (page - 1) * pageSize + 1): KikoeruWorksPage {
  const items = Array.from({ length: Math.min(pageSize, totalCount - start + 1) }, (_, i) => ({
    ...work, id: `kikoeru:root-3:${start + i}`, title: `作品 ${start + i}`,
  }));
  return { items, currentPage: page, pageSize, totalCount, totalPages: Math.ceil(totalCount / pageSize) };
}

function tauriWorks(mobile: boolean, read: (page: number, id: string) => KikoeruWorksPage | Promise<KikoeruWorksPage>) {
  localStorage.setItem("library.pageSize", "12");
  const requests = vi.fn(async (channel: string, input?: unknown) => {
    if (channel !== channels.asmrPlaylistsWorks) return snapshot;
    const { page, playlistId } = input as { page: number; playlistId: string };
    return read(page, playlistId);
  });
  window.dlsitePlayer = { ...window.dlsitePlayer, isTauri: true, isMobile: mobile, invoke: requests as typeof window.dlsitePlayer.invoke };
  return () => requests.mock.calls.filter(([channel]) => channel === channels.asmrPlaylistsWorks).map(([, input]) => input);
}

function playlistScroll(container: HTMLElement) {
  const list = container.querySelector<HTMLElement>(".fs-library-results")!;
  let extent = 4200;
  Object.defineProperties(list, {
    clientHeight: { value: 600 },
    scrollHeight: { get: () => extent },
  });
  return (top: number) => {
    fireEvent.scroll(list, { target: { scrollTop: top } });
    extent = top + 3600;
    return list;
  };
}

describe("AsmrPlaylistsView", () => {
  afterEach(() => localStorage.removeItem("library.pageSize"));
  beforeEach(() => {
    sessionStorage.clear();
    const invoke = vi.fn(async (channel) => {
      if (channel === channels.asmrPlaylistsGet || channel === channels.asmrPlaylistsSync) return snapshot;
      if (channel === channels.asmrPlaylistsWorks) return { items: [work], currentPage: 1, pageSize: 48, totalCount: 60, totalPages: 2 };
      return null;
    });
    window.dlsitePlayer = { on: vi.fn(() => vi.fn()), invoke: invoke as NonNullable<typeof window.dlsitePlayer>["invoke"] };
  });

  it("offers connection and login separately without requesting private playlists", () => {
    const { props, rerenderProps } = setup({ root: null });
    expect(screen.getByRole("heading", { name: "连接 ASMR.ONE" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "返回 ASMR.ONE" }));
    expect(props.onBack).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "连接 ASMR.ONE" }));
    expect(props.onConnectAsmr).toHaveBeenCalledOnce();
    rerenderProps({ root, username: null });
    expect(screen.getByRole("heading", { name: "登录 ASMR.ONE" })).toBeVisible();
    expect(screen.getByRole("button", { name: "返回 ASMR.ONE" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "登录 ASMR.ONE" }));
    expect(props.onLogin).toHaveBeenCalledOnce();
    expect(window.dlsitePlayer!.invoke).not.toHaveBeenCalled();
  });

  it("automatically syncs and separates created and liked playlists", async () => {
    setup();
    await screen.findByRole("button", { name: /睡前收藏/ });
    await waitFor(() => expect(window.dlsitePlayer!.invoke).toHaveBeenCalledWith(channels.asmrPlaylistsSync, { rootId: 3, username: "alice" }));
    fireEvent.click(screen.getByRole("button", { name: "我创建的" }));
    expect(screen.queryByRole("button", { name: /雨声合集/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "我收藏的" }));
    expect(screen.getByRole("button", { name: /雨声合集/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /睡前收藏/ })).toBeNull();
  });

  it("手动同步立即显示进度、避免重复提交，快速成功也保留完成提示", async () => {
    setup();
    await screen.findByRole("button", { name: /睡前收藏/ });
    const button = await screen.findByRole("button", { name: "从 ASMR.ONE 同步" });
    expect(screen.queryByText("已同步")).toBeNull();
    let finish!: (s: AsmrPlaylistsSnapshot) => void;
    const invoke = vi.mocked(window.dlsitePlayer.invoke);
    invoke.mockClear().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.click(button);
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("status")).toHaveTextContent("正在同步");
    fireEvent.click(button);
    await waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    finish(snapshot);
    expect(await screen.findByText("已同步")).toBeVisible();
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("已同步")).toBeVisible();
  });

  it.each([false, true])("同步列表后等待当前页作品刷新，失败时保留可用作品并提示，Tauri %s", async isTauri => {
    if (isTauri) tauriWorks(false, () => ({ items: [work], currentPage: 1, pageSize: 12, totalCount: 1, totalPages: 1 }));
    setup();
    fireEvent.click(await screen.findByRole("button", {name: /睡前收藏/}));
    const card = await screen.findByRole("button", {name: "选择作品 林间小憩"});
    const button = await screen.findByRole("button", {name: "从 ASMR.ONE 同步"});
    let reject!: (error: Error) => void;
    vi.mocked(window.dlsitePlayer.invoke).mockImplementation(async (channel) => {
      if (channel === channels.asmrPlaylistsWorks) return new Promise((_, fail) => { reject = fail; });
      return snapshot;
    });
    fireEvent.click(button);
    await waitFor(() => expect(reject).toBeDefined());
    expect(button).toBeDisabled();
    expect(screen.queryByText("已同步")).toBeNull();
    reject(new Error("KIKOERU_ERROR:offline:连接中断。"));
    expect(await screen.findByText("同步失败")).toBeVisible();
    expect(await screen.findByRole("alert")).toHaveTextContent("连接中断。 已保留当前作品。");
    expect(card).toBeVisible();
    expect(button).toBeEnabled();
  });

  it.each([1, 2])("手动同步时第 %i 页尚未返回，旧响应不能代替本次同步后的作品", async slowPage => {
    let finish!: (page: KikoeruWorksPage) => void;
    let refreshed = false;
    const requests = tauriWorks(true, page => {
      if (refreshed) return { ...playlistPage(page, 12, 1), items: [work] };
      if (page === slowPage) return new Promise(resolve => { finish = resolve; });
      return playlistPage(page, 12, 24);
    });
    const { container } = setup();
    fireEvent.click(await screen.findByRole("button", { name: /睡前收藏/ }));
    if (slowPage === 2) {
      await screen.findByText("作品 12");
      playlistScroll(container)(2400);
    }
    await waitFor(() => expect(finish).toBeDefined());
    refreshed = true;
    const sync = await screen.findByRole("button", { name: "从 ASMR.ONE 同步" });
    vi.mocked(window.dlsitePlayer.invoke).mockResolvedValueOnce({ ...snapshot, playlists: [{ ...snapshot.playlists[0], workCount: 1 }] });
    await act(async () => { fireEvent.click(sync); });
    await act(async () => finish(playlistPage(slowPage, 12, 24)));
    expect(await screen.findByText("已同步")).toBeVisible();
    expect(screen.getByText("林间小憩")).toBeVisible();
    expect(screen.queryByText("作品 1")).toBeNull();
    expect(requests().map(input => (input as { page: number }).page))
      .toEqual(slowPage === 1 ? [1, 1] : [1, 2, 1]);
  });

  it("在另一歌单添加作品后，原歌单先前未完成的读取不能盖掉本次修改", async () => {
    window.dlsitePlayer.isTauri = true;
    let finish!: (page: KikoeruWorksPage) => void;
    let added = false;
    const old = playlistPage(1, 40, 1);
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === channels.asmrPlaylistsWorks) {
        if ((payload as { playlistId: string }).playlistId === "liked") return { ...old, items: [work] };
        if (!added) return new Promise(resolve => { finish = resolve; });
        return { ...old, items: [...old.items, work], totalCount: 2 };
      }
      if (channel === channels.asmrPlaylistsMemberships || channel === channels.asmrPlaylistsSetMembership) {
        if (channel === channels.asmrPlaylistsSetMembership) added = true;
        return [{ id: "mine", name: "睡前收藏", included: added, workCount: added ? 2 : 1 }];
      }
      return { ...snapshot, playlists: [{ ...snapshot.playlists[0], workCount: added ? 2 : 1 }, snapshot.playlists[1]] };
    });
    window.dlsitePlayer.invoke = invoke as typeof window.dlsitePlayer.invoke;
    setup();
    fireEvent.click(await screen.findByRole("button", { name: /睡前收藏/ }));
    await waitFor(() => expect(finish).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "全部播放列表" }));
    fireEvent.click(screen.getByRole("button", { name: /雨声合集/ }));
    fireEvent.click(await screen.findByRole("button", { name: "将 林间小憩 加入 ASMR.ONE 播放列表" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "睡前收藏" }));
    await screen.findByText("已加入「睡前收藏」");
    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    await act(async () => finish(old));
    fireEvent.click(screen.getByRole("button", { name: "全部播放列表" }));
    fireEvent.click(await screen.findByRole("button", { name: /睡前收藏 2 部作品/ }));
    expect(await screen.findByText("作品 1")).toBeVisible();
    expect(await screen.findByText("林间小憩")).toBeVisible();
  });

  it.each([[true, false], [true, true], [false, false], [false, true]])(
    "跨歌单修改后手动同步保留两次提交并重读当前歌单，先提交修改 %s，目录读取迟到 %s", async (editFirst, delayed) => {
      window.dlsitePlayer.isTauri = true;
      let save!: () => void;
      let sync!: () => void;
      let finishRead: (() => void) | undefined;
      let directory = snapshot;
      let reads = 0;
      let syncs = 0;
      const member = (included: boolean) => [{ id: "mine", name: "睡前收藏", included, workCount: null }];
      vi.mocked(window.dlsitePlayer.invoke).mockImplementation(async channel => {
        if (channel === channels.asmrPlaylistsGet) {
          const local = directory;
          if (delayed && local !== snapshot && !finishRead) await new Promise<void>(resolve => { finishRead = resolve; });
          return local;
        }
        if (channel === channels.asmrPlaylistsSync) {
          if (++syncs === 1) return snapshot;
          // The directory may commit before the edit but reach the view later.
          const commit = () => {
            directory = { ...directory, syncedAt: "2026-11-05T08:01:00.000Z", playlists: [
              ...directory.playlists, { ...snapshot.playlists[0], id: "external", name: "另一端新增" },
            ] };
            return directory;
          };
          const committed = editFirst ? null : commit();
          await new Promise<void>(resolve => { sync = resolve; });
          return committed ?? commit();
        }
        if (channel === channels.asmrPlaylistsMemberships) return member(false);
        if (channel === channels.asmrPlaylistsSetMembership) {
          await new Promise<void>(resolve => { save = resolve; });
          directory = { ...directory, playlists: directory.playlists.map(row => row.id === "mine" ? { ...row, workCount: 61 } : row) };
          return member(true);
        }
        if (channel === channels.asmrPlaylistsWorks) {
          const next = { ...work, id: "kikoeru:root-3:74", title: "远端新作" };
          return { ...playlistPage(1, 40, 1), items: [++reads === 1 ? work : next] };
        }
        throw new Error(channel);
      });
      setup();
      fireEvent.click(await screen.findByRole("button", { name: /雨声合集/ }));
      fireEvent.click(await screen.findByRole("button", { name: "将 林间小憩 加入 ASMR.ONE 播放列表" }));
      fireEvent.click(await screen.findByRole("checkbox", { name: "睡前收藏" }));
      await waitFor(() => expect(save).toBeDefined());
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      fireEvent.click(await screen.findByRole("button", { name: "从 ASMR.ONE 同步" }));
      await waitFor(() => expect(sync).toBeDefined());
      await act(async () => save());
      if (delayed) expect(finishRead).toBeDefined();
      await act(async () => sync());
      expect(await screen.findByText("已同步")).toBeVisible();
      await act(async () => finishRead?.());
      expect(reads).toBe(2);
      expect(screen.getByText("远端新作")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "全部播放列表" }));
      expect(screen.getByRole("button", { name: /另一端新增/ })).toBeVisible();
      expect(screen.getByRole("button", { name: /睡前收藏 61 部作品/ })).toBeVisible();
    });

  it.each([1, 2])("手动同步中修改当前歌单 %i 次，等最后一次刷新完成再提示同步结果", async changes => {
    window.dlsitePlayer.isTauri = true;
    const pending: (() => void)[] = [];
    let reads = 0;
    let included = true;
    vi.mocked(window.dlsitePlayer.invoke).mockImplementation(async (channel, input) => {
      if (channel === channels.asmrPlaylistsWorks) {
        const page = included ? { ...playlistPage(1, 40, 1), items: [work] } : playlistPage(1, 40, 0);
        if (++reads > 1) await new Promise<void>(resolve => pending.push(resolve));
        return page;
      }
      if (channel === channels.asmrPlaylistsMemberships || channel === channels.asmrPlaylistsSetMembership) {
        if (channel === channels.asmrPlaylistsSetMembership) included = (input as AsmrMembershipChange).included;
        return [{ id: "mine", name: "睡前收藏", included, workCount: Number(included) }];
      }
      return { ...snapshot, playlists: [{ ...snapshot.playlists[0], workCount: Number(included) }] };
    });
    setup();
    fireEvent.click(await screen.findByRole("button", { name: /睡前收藏/ }));
    const open = await screen.findByRole("button", { name: "将 林间小憩 加入 ASMR.ONE 播放列表" });
    const sync = await screen.findByRole("button", { name: "从 ASMR.ONE 同步" });
    fireEvent.click(sync);
    await waitFor(() => expect(pending).toHaveLength(1));
    fireEvent.click(open);
    for (let i = 0; i < changes; i++) {
      fireEvent.click(await screen.findByRole("checkbox", { name: "睡前收藏" }));
      await waitFor(() => expect(pending).toHaveLength(i + 2));
    }
    fireEvent.click(await screen.findByRole("button", { name: "完成" }));
    await act(async () => pending.slice(0, -1).forEach(finish => finish()));
    expect(sync).toBeDisabled();
    expect(screen.queryByText("已同步")).toBeNull();
    await act(async () => pending.at(-1)!());
    expect(await screen.findByText("已同步")).toBeVisible();
    expect(await screen.findByText(changes === 1 ? "这个播放列表还是空的" : "林间小憩")).toBeVisible();
  });

  it("手动同步后立即重开同一作品的菜单，勾选反映另一设备的修改", async () => {
    window.dlsitePlayer.isTauri = true;
    let added = false;
    vi.mocked(window.dlsitePlayer.invoke).mockImplementation(async channel => {
      if (channel === channels.asmrPlaylistsWorks) return { ...playlistPage(1, 40, 1), items: [work] };
      if (channel === channels.asmrPlaylistsMemberships) {
        return [{ id: "mine", name: "睡前收藏", included: added, workCount: Number(added) }];
      }
      return { ...snapshot, playlists: [{ ...snapshot.playlists[0], workCount: Number(added) }, snapshot.playlists[1]] };
    });
    setup();
    fireEvent.click(await screen.findByRole("button", { name: /雨声合集/ }));
    const open = await screen.findByRole("button", { name: "将 林间小憩 加入 ASMR.ONE 播放列表" });
    fireEvent.click(open);
    expect(await screen.findByRole("checkbox", { name: "睡前收藏" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    added = true;
    fireEvent.click(await screen.findByRole("button", { name: "从 ASMR.ONE 同步" }));
    await screen.findByText("已同步");
    fireEvent.click(open);
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "睡前收藏" })).toBeChecked());
  });

  it.each([false, true])("同步时改看另一歌单，当前歌单刷新失败不会夹带旧的成功提示，移动端 %s", async mobile => {
    tauriWorks(mobile, page => playlistPage(page, 12, 2));
    setup();
    fireEvent.click(await screen.findByRole("button", { name: /睡前收藏/ }));
    await screen.findByText("作品 1");
    let finish!: (snapshot: AsmrPlaylistsSnapshot) => void;
    const invoke = vi.mocked(window.dlsitePlayer.invoke);
    invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.click(await screen.findByRole("button", { name: "从 ASMR.ONE 同步" }));
    await waitFor(() => expect(finish).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "全部播放列表" }));
    fireEvent.click(screen.getByRole("button", { name: /雨声合集/ }));
    const card = await screen.findByText("作品 2");
    invoke.mockRejectedValueOnce(new Error("KIKOERU_ERROR:offline:连接中断。"));
    finish({ ...snapshot, playlists: [snapshot.playlists[0], { ...snapshot.playlists[1], workCount: 3 }] });
    expect(await screen.findByRole("alert")).toHaveTextContent("连接中断。 已保留当前作品。");
    expect(await screen.findByRole("button", { name: "从 ASMR.ONE 同步" })).toBeEnabled();
    expect(screen.queryByText("已同步")).toBeNull();
    expect(card).toBeVisible();
  });

  it("只在收藏分类为空时说明如何收藏别人分享的歌单", async () => {
    vi.mocked(window.dlsitePlayer!.invoke).mockResolvedValue({ ...snapshot, playlists: snapshot.playlists.slice(0, 1) });
    setup();
    await screen.findByRole("button", { name: /睡前收藏/ });
    fireEvent.click(screen.getByRole("button", { name: "我收藏的" }));
    expect(await screen.findByText(/打开别人分享的播放列表/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "全部列表" }));
    expect(screen.queryByText(/打开别人分享的播放列表/)).toBeNull();
  });

  it("opens paged playlist works and routes selection and playback to the library", async () => {
    const { props } = setup();
    fireEvent.click(await screen.findByRole("button", { name: /睡前收藏/ }));
    await screen.findByRole("button", { name: "选择作品 林间小憩" });
    expect(window.dlsitePlayer!.invoke).toHaveBeenCalledWith(channels.asmrPlaylistsWorks,
      { rootId: 3, username: "alice", playlistId: "mine", page: 1, pageSize: 48 });
    expect(props.libraryProps.onOpenDetails).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "选择作品 林间小憩" }));
    expect(props.libraryProps.onOpenDetails).toHaveBeenCalledExactlyOnceWith(work);
    fireEvent.click(screen.getByRole("button", { name: "播放作品 林间小憩" }));
    expect(props.libraryProps.onOpenDetails).toHaveBeenCalledTimes(1);
    expect(props.libraryProps.onContinuePlay).toHaveBeenCalledWith(work);
    expect(screen.queryByRole("combobox", { name: "排序" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    await waitFor(() => expect(window.dlsitePlayer!.invoke).toHaveBeenCalledWith(channels.asmrPlaylistsWorks,
      { rootId: 3, username: "alice", playlistId: "mine", page: 2, pageSize: 48 }));
  });

  it.each([false, true])("Tauri 歌单提前两屏加载、分批显示、去重并保持原位，移动端 %s", async mobile => {
    let finish!: (page: KikoeruWorksPage) => void;
    const requests = tauriWorks(mobile, page => page === 1 ? playlistPage(1, 18, 35)
      : new Promise(resolve => { finish = resolve; }));
    const { container } = setup();
    fireEvent.click(await screen.findByRole("button", { name: /睡前收藏/ }));
    const first = await screen.findByRole("button", { name: "选择作品 作品 1" });
    expect(screen.queryByRole("button", { name: "下一页" })).toBeNull();
    expect(screen.queryByText("作品 13")).toBeNull();
    const scroll = playlistScroll(container);
    const list = scroll(2400);
    expect(await screen.findByText("作品 18")).toBeVisible();
    await waitFor(() => expect(requests()).toEqual([1, 2].map(page =>
      ({ rootId: 3, username: "alice", playlistId: "mine", page, pageSize: 12 }))));
    finish(playlistPage(2, 18, 35, 18));
    expect(await screen.findByText("作品 24")).toBeVisible();
    expect(screen.queryByText("作品 25")).toBeNull();
    expect(screen.getAllByText("作品 18")).toHaveLength(1);
    expect(first).toBeVisible();
    expect(list.scrollTop).toBe(2400);
    scroll(4200);
    expect(await screen.findByText("作品 35")).toBeVisible();
    expect(screen.getByText("已显示全部作品")).toBeVisible();
    expect(requests()).toHaveLength(2);
  });

  it("先显示较短的服务端页，失败仅重试缺页，整页重复时停止", async () => {
    let failed = false;
    const requests = tauriWorks(false, page => {
      if (page === 2 && !failed) {
        failed = true;
        throw new Error("KIKOERU_ERROR:offline:连接中断。");
      }
      return playlistPage(page, 8, 32, page === 1 ? 1 : 9);
    });
    const { container } = setup();
    fireEvent.click(await screen.findByRole("button", { name: /睡前收藏/ }));
    const retry = await screen.findByRole("button", { name: "重新加载" });
    expect(screen.getByText("作品 8")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(retry);
    await screen.findByText("作品 12");
    playlistScroll(container)(2400);
    expect(await screen.findByText("已显示全部作品")).toBeVisible();
    expect(screen.getByText("作品 16")).toBeVisible();
    expect(requests().map(input => (input as { page: number }).page)).toEqual([1, 2, 2, 3]);
  });

  it.each([false, true])("只在当前歌单逐页搜索，复用已读批次，清空恢复浏览位置，移动端 %s", async mobile => {
    const requests = tauriWorks(mobile, (page, id) => {
      const result = playlistPage(page, 12, id === "mine" ? 37 : 2);
      if (page === 4) result.items[0].metadataJson = { voiceActors: ["小雨"], genres: ["睡前"] };
      return result;
    });
    const { container } = setup();
    fireEvent.click(await screen.findByRole("button", { name: /睡前收藏/ }));
    await screen.findByText("作品 12");
    const list = playlistScroll(container)(2400);
    await screen.findByText("作品 24");
    const search = screen.getByRole("searchbox", { name: "搜索此播放列表" });
    expect(requests()).toHaveLength(2);
    await act(async () => { fireEvent.change(search, { target: { value: "xiao" } }); });
    expect(requests()).toHaveLength(2);
    fireEvent.change(search, { target: { value: "作者 小雨　睡前" } });
    expect(screen.queryByText("没有找到匹配的作品")).toBeNull();
    expect(await screen.findByText("作品 37")).toBeVisible();
    expect(screen.queryByText("作品 1")).toBeNull();
    expect(list.scrollTop).toBe(0);
    fireEvent.change(search, { target: { value: "没有的作品" } });
    expect(screen.getByText("没有找到匹配的作品")).toBeVisible();
    await act(async () => { fireEvent.change(search, { target: { value: "" } }); });
    expect(screen.getByText("作品 24")).toBeVisible();
    expect(screen.queryByText("作品 25")).toBeNull();
    expect(list.scrollTop).toBe(2400);
    expect(requests()).toEqual([1, 2, 3, 4].map(page => ({ rootId: 3, username: "alice", playlistId: "mine", page, pageSize: 12 })));
    expect(vi.mocked(window.dlsitePlayer.invoke).mock.calls.every(([channel]) =>
      [channels.asmrPlaylistsGet, channels.asmrPlaylistsSync, channels.asmrPlaylistsWorks].some(name => name === channel))).toBe(true);
  });

  it("歌单搜索中途失败时仅重试缺页，另一个歌单保持独立", async () => {
    let failed = false;
    const requests = tauriWorks(true, (page, id) => {
      if (page === 2 && !failed) {
        failed = true;
        throw new Error("KIKOERU_ERROR:offline:连接中断。");
      }
      return playlistPage(page, 12, id === "mine" ? 13 : 2);
    });
    setup();
    fireEvent.click(await screen.findByRole("button", { name: /睡前收藏/ }));
    await screen.findByText("作品 12");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "作品 13" } });
    fireEvent.click(await screen.findByRole("button", { name: "重新加载" }));
    expect(await screen.findByText("作品 13")).toBeVisible();
    expect(requests().map(input => (input as { page: number }).page)).toEqual([1, 2, 2]);
    fireEvent.click(screen.getByRole("button", { name: "全部播放列表" }));
    expect(screen.getByRole("searchbox")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: /雨声合集/ }));
    expect(await screen.findByText("作品 2")).toBeVisible();
    expect(screen.getByRole("searchbox")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "全部播放列表" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /睡前收藏/ })); });
    expect(screen.getByRole("searchbox")).toHaveValue("作品 13");
    expect(screen.getByText("作品 13")).toBeVisible();
    expect(requests()).toHaveLength(4);
  });

  it("下拉只聚焦可见层，歌单匹配足一批时按滚动继续搜，清空停止追页", async () => {
    let finish!: (page: KikoeruWorksPage) => void;
    const requests = tauriWorks(true, page => page === 1 ? playlistPage(1, 12, 48)
      : new Promise(resolve => { finish = resolve; }));
    const { container } = setup();
    const pull = (element: HTMLElement) => {
      const at = (clientY: number) => ({ identifier: 1, clientX: 80, clientY });
      fireEvent.touchStart(element, { touches: [at(180)] });
      fireEvent.touchMove(element, { touches: [at(320)] });
      fireEvent.touchEnd(element, { touches: [], changedTouches: [at(320)] });
    };
    const playlist = await screen.findByRole("button", { name: /睡前收藏/ });
    pull(playlist);
    expect(screen.getByRole("searchbox", { name: "搜索播放列表" })).toHaveFocus();
    fireEvent.click(playlist);
    pull(await screen.findByText("作品 1"));
    const input = screen.getByRole("searchbox", { name: "搜索此播放列表" });
    expect(input).toHaveFocus();
    pull(playlist);
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "作品" } });
    expect(requests()).toHaveLength(1);
    playlistScroll(container)(2400);
    await waitFor(() => expect(finish).toBeDefined());
    fireEvent.change(input, { target: { value: "无匹配" } });
    fireEvent.change(input, { target: { value: "" } });
    await act(async () => finish(playlistPage(2, 12, 48)));
    expect(requests()).toHaveLength(2);
    expect(screen.getByText("作品 12")).toBeVisible();
    expect(screen.queryByText("作品 13")).toBeNull();
  });

  it("在移动端进入详情时暂停补齐首批，返回后继续，切换歌单丢弃之前的迟到响应", async () => {
    let finish!: (page: KikoeruWorksPage) => void;
    const requests = tauriWorks(true, (page, id) => id === "liked" ? playlistPage(1, 12, 1)
      : page === 1 ? playlistPage(1, 6, 24) : new Promise(resolve => { finish = resolve; }));
    const { container } = setup();
    container.classList.add("mobile-page");
    fireEvent.click(await screen.findByRole("button", { name: /睡前收藏/ }));
    container.setAttribute("inert", "");
    await screen.findByText("作品 6");
    expect(requests()).toHaveLength(1);
    container.removeAttribute("inert");
    await waitFor(() => expect(finish).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "全部播放列表" }));
    fireEvent.click(screen.getByRole("button", { name: /雨声合集/ }));
    await screen.findByText("已显示全部作品");
    await act(async () => finish(playlistPage(2, 6, 24)));
    expect(screen.getByText("作品 1")).toBeVisible();
    expect(screen.queryByText("作品 6")).toBeNull();
    expect(screen.queryByText("作品 12")).toBeNull();
    expect(requests()).toHaveLength(3);
  });

  it("从桌面端详情返回恢复已加载批次和焦点，手动同步后移除消失的尾页", async () => {
    let total = 13;
    const requests = tauriWorks(false, page => playlistPage(page, 12, total));
    const returnPosition = { current: null };
    const first = setup({ libraryProps: { onOpenDetails: vi.fn(), returnPosition } });
    fireEvent.click(await screen.findByRole("button", { name: /睡前收藏/ }));
    await screen.findByText("作品 12");
    playlistScroll(first.container)(2400);
    fireEvent.click(await screen.findByRole("button", { name: "选择作品 作品 13" }));
    first.unmount();
    const second = setup(first.props, first.client);
    expect(await screen.findByRole("button", { name: "选择作品 作品 13" })).toHaveFocus();
    expect(second.container.querySelector(".fs-library-results")?.scrollTop).toBe(2400);
    expect(requests()).toHaveLength(2);
    total = 12;
    fireEvent.click(screen.getByRole("button", { name: "从 ASMR.ONE 同步" }));
    await screen.findByText("已同步");
    expect(screen.queryByText("作品 13")).toBeNull();
    expect(screen.getByText("作品 12")).toBeVisible();
    expect(requests()).toHaveLength(3);
  });

  it.each([false, true])("跨页面折返保留目录搜索、滚动位置和各歌单已读批次，无需重载，移动端 %s", async mobile => {
    const requests = tauriWorks(mobile, (page, id) => playlistPage(page, 12, id === "mine" ? 60 : 2));
    const first = setup();
    await screen.findByRole("button", { name: /睡前收藏/ });
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "睡前" } });
    fireEvent.click(screen.getByRole("button", { name: "我创建的" }));
    fireEvent.scroll(first.container.querySelector(".asmr-playlists-directory")!, { target: { scrollTop: 85 } });
    fireEvent.click(screen.getByRole("button", { name: /睡前收藏/ }));
    await screen.findByText("作品 12");
    playlistScroll(first.container)(2400);
    await screen.findByText("作品 24");
    first.unmount();

    const next = setup(first.props, first.client);
    expect(screen.getByText("作品 24")).toBeVisible();
    expect(next.container.querySelector(".fs-library-results")?.scrollTop).toBe(2400);
    fireEvent.click(screen.getByRole("button", { name: "全部播放列表" }));
    expect(screen.getByRole("searchbox")).toHaveValue("睡前");
    expect(screen.getByRole("button", { name: "我创建的" })).toHaveAttribute("aria-pressed", "true");
    expect(next.container.querySelector(".asmr-playlists-directory")?.scrollTop).toBe(85);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "全部列表" }));
    fireEvent.click(screen.getByRole("button", { name: /雨声合集/ }));
    await screen.findByText("作品 2");
    expect(next.container.querySelector(".fs-library-results")?.scrollTop).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "全部播放列表" }));
    fireEvent.click(screen.getByRole("button", { name: /睡前收藏/ }));
    expect(screen.getByText("作品 24")).toBeVisible();
    expect(next.container.querySelector(".fs-library-results")?.scrollTop).toBe(2400);
    expect(requests()).toEqual(["mine", "mine", "liked"].map((playlistId, i) =>
      ({ rootId: 3, username: "alice", playlistId, page: i === 1 ? 2 : 1, pageSize: 12 })));
    expect(vi.mocked(window.dlsitePlayer.invoke).mock.calls.filter(([name]) => name === channels.asmrPlaylistsSync)).toHaveLength(1);
    next.unmount();
  });

  it.each([false, true])("切走时尚未返回的第二页仍能复用，目录时间变化不会重拉作品，移动端 %s", async mobile => {
    let finish!: (page: KikoeruWorksPage) => void;
    const requests = tauriWorks(mobile, page => page === 1 ? playlistPage(1, 12, 60)
      : new Promise(resolve => { finish = resolve; }));
    const first = setup();
    fireEvent.click(await screen.findByRole("button", { name: /睡前收藏/ }));
    await screen.findByText("作品 12");
    playlistScroll(first.container)(2400);
    await waitFor(() => expect(finish).toBeDefined());
    first.unmount();
    setup(first.props, first.client);
    await act(async () => finish(playlistPage(2, 12, 60)));
    expect(await screen.findByText("作品 24")).toBeVisible();
    vi.mocked(window.dlsitePlayer.invoke).mockResolvedValueOnce({ ...snapshot, syncedAt: "2026-11-05T08:01:00.000Z" });
    await act(() => first.client.invalidateQueries({ queryKey: [...asmrPlaylistKey(root, "alice"), "sync"] }));
    expect(requests()).toHaveLength(2);
  });

  it("数量不变的旧歌单在稍后回访时先展示原内容，再核对替换的作品", async () => {
    let finish!: (data: KikoeruWorksPage) => void;
    let reads = 0;
    tauriWorks(true, () => ++reads === 1 ? playlistPage(1, 12, 60)
      : new Promise(resolve => { finish = resolve; }));
    const first = setup();
    fireEvent.click(await screen.findByRole("button", { name: /睡前收藏/ }));
    await screen.findByText("作品 1");
    first.unmount();
    const key = [...asmrPlaylistKey(root, "alice"), "works", "mine", "scroll", 12];
    first.client.setQueryData(key, first.client.getQueryData(key), { updatedAt: Date.now() - 301_000 });
    const next = setup(first.props, first.client);
    expect(screen.getByText("作品 1")).toBeVisible();
    await waitFor(() => expect(reads).toBe(2));
    await act(async () => finish(playlistPage(1, 12, 60, 2)));
    expect(await screen.findByText("作品 13")).toBeVisible();
    expect(screen.queryByText("作品 1")).toBeNull();
    next.unmount();
  });

  it("启动同步跨页面复用，较慢的旧响应不能覆盖主动修改后的目录", async () => {
    const invoke = vi.mocked(window.dlsitePlayer.invoke);
    let finish!: (value: AsmrPlaylistsSnapshot) => void;
    invoke.mockResolvedValueOnce(snapshot).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = setup();
    await waitFor(() => expect(finish).toBeDefined());
    first.unmount();
    const next = setup(first.props, first.client);
    expect(screen.getByRole("button", { name: /睡前收藏/ })).toBeVisible();
    expect(invoke).toHaveBeenCalledTimes(2);
    act(() => {
      next.client.setQueryData([...asmrPlaylistKey(root, "alice"), "snapshot"], {
        ...snapshot, playlists: [{ ...snapshot.playlists[0], workCount: 61 }],
      });
    });
    await screen.findByRole("button", { name: /睡前收藏 61 部作品/ });
    await act(async () => finish(snapshot));
    await screen.findByRole("button", { name: "从 ASMR.ONE 同步" });
    expect(screen.getByRole("button", { name: /睡前收藏 61 部作品/ })).toBeVisible();
  });

  it.each([false, true])("歌单超过缓存预算时先释放最久没有再打开的歌单，移动端 %s", async mobile => {
    const limit = mobile ? 8 : 16;
    const lists = Array.from({ length: limit + 1 }, (_, i) => ({ ...snapshot.playlists[0],
      id: String(i), name: `列表 ${i}`, workCount: 1 }));
    const requests = tauriWorks(mobile, () => playlistPage(1, 12, 1));
    vi.mocked(window.dlsitePlayer.invoke).mockResolvedValueOnce({ ...snapshot, playlists: lists })
      .mockResolvedValueOnce({ ...snapshot, playlists: lists });
    const { client } = setup();
    await screen.findByRole("button", { name: /列表 0 / });
    for (const i of [...Array(limit).keys(), 0, limit]) {
      fireEvent.click(screen.getByRole("button", { name: new RegExp(`^列表 ${i} `) }));
      await screen.findByText("作品 1");
      fireEvent.click(screen.getByRole("button", { name: "全部播放列表" }));
    }
    expect(requests()).toHaveLength(limit + 1);
    const cached = client.getQueriesData({ queryKey: [...asmrPlaylistKey(root, "alice"), "works"] })
      .filter(([, data]) => data).map(([key]) => key[5]);
    expect(cached).toHaveLength(limit);
    expect(cached).toContain("0");
    expect(cached).not.toContain("1");
  });

  it("同名账号换来源和清理缓存后不会带入原来的搜索、批次或位置", async () => {
    const requests = tauriWorks(false, page => playlistPage(page, 12, 60));
    const first = setup();
    await screen.findByRole("button", { name: /睡前收藏/ });
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "睡前" } });
    fireEvent.click(screen.getByRole("button", { name: /睡前收藏/ }));
    await screen.findByText("作品 12");
    playlistScroll(first.container)(2400);
    await screen.findByText("作品 24");
    first.rerenderProps({ root: { ...root, id: 4 } });
    expect(await screen.findByRole("button", { name: /雨声合集/ })).toBeVisible();
    expect(screen.getByRole("searchbox")).toHaveValue("");
    first.unmount();
    first.client.removeQueries({ queryKey: ["asmr-playlists"] });
    const next = setup(first.props, first.client);
    expect(await screen.findByText("作品 12")).toBeVisible();
    expect(next.container.querySelector(".fs-library-results")?.scrollTop).toBe(0);
    expect(requests()).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "全部播放列表" }));
    expect(screen.getByRole("searchbox")).toHaveValue("");
  });

  it("Tauri 冷启动沿用已选歌单，忽略旧手动翻页的页码", async () => {
    sessionStorage.setItem("asmr.playlists.selection:alice", JSON.stringify({ id: "mine", page: 6, filter: "owned" }));
    const requests = tauriWorks(false, page => playlistPage(page, 12, 120));
    setup();
    expect(await screen.findByText("作品 1")).toBeVisible();
    await screen.findByRole("button", { name: "从 ASMR.ONE 同步" });
    expect(requests().every(input => (input as { page: number }).page === 1)).toBe(true);
    expect(screen.queryByText("作品 13")).toBeNull();
  });

  it("按名称搜索与分类组合筛选，返回目录后保留搜索", async () => {
    setup();
    await screen.findByRole("button", { name: /睡前收藏/ });
    const search = screen.getByRole("searchbox", { name: "搜索播放列表" });
    fireEvent.change(search, { target: { value: " 雨声 " } });
    expect(screen.queryByRole("button", { name: /睡前收藏/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "我创建的" }));
    expect(screen.getByText("没有找到匹配的播放列表")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "我收藏的" }));
    fireEvent.click(screen.getByRole("button", { name: /雨声合集/ }));
    await screen.findByRole("heading", { name: "雨声合集" });
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "全部播放列表" }));
    expect(screen.getByRole("searchbox", { name: "搜索播放列表" })).toHaveValue(" 雨声 ");
    expect(screen.getByRole("button", { name: "我收藏的" })).toHaveAttribute("aria-pressed", "true");
  });

  it.each(["darwin", "win32"] as const)("%s 从详情逐层右滑回歌单、目录和作品库，只有可见层响应 ⌘K", async platform => {
    const requests = tauriWorks(false, () => playlistPage(1, 12, 1));
    window.dlsitePlayer.platform = platform;
    expect(navigator.maxTouchPoints ?? 0).toBe(0);
    function Workspace() {
      const [playlists, showPlaylists] = useState(false);
      const [detail, showDetail] = useState(false);
      useMobileBack(false, () => {
        if (detail) showDetail(false);
        else showPlaylists(false);
        return true;
      });
      return <section className="workspace">
        <DesktopPages playerOpen={false} detail={detail && <h1>作品详情</h1>} catalog={<>
          <MobilePage name="index" covered={playlists}>
            <KikoeruLibraryView root={root} works={[]} sourceScope="asmr" searchQuery="" onSearchQueryChange={vi.fn()}
              onOpenDetails={vi.fn()} onOpenAsmrPlaylists={() => showPlaylists(true)} />
          </MobilePage>
          {playlists && <MobilePage name="asmr-playlists" covered={false}>
            <AsmrPlaylistsView root={root} username="alice" onBack={() => showPlaylists(false)}
              onLogin={vi.fn()} onConnectAsmr={vi.fn()} libraryProps={{ onOpenDetails: () => showDetail(true) }} />
          </MobilePage>}
        </>} />
      </section>;
    }

    const route = gallerySwipeRouter();
    const back = (origin: HTMLElement, under: HTMLElement) => {
      const panel = origin.closest<HTMLElement>('.detail-stack, [data-page="playlist"], [data-page="asmr-playlists"]')!;
      // jsdom has no layout. A full-width pan needs no remaining animation.
      Object.defineProperty(panel, "offsetWidth", { value: 400 });
      panel.animate = vi.fn();
      const hit = document.elementFromPoint;
      document.elementFromPoint = () => origin;
      try {
        const send = (phase: "start" | "move" | "end", dx: number) => {
          if (platform === "darwin") return act(() => route([150, 200, -dx, phase]));
          const contact = { identifier: 1, clientX: 150 + dx, clientY: 200 };
          if (phase === "start") fireEvent.touchStart(origin, { touches: [contact] });
          else if (phase === "move") fireEvent.touchMove(origin, { touches: [contact] });
          else fireEvent.touchEnd(origin, { touches: [], changedTouches: [contact] });
        };
        send("start", platform === "darwin" ? 10 : 0);
        send("move", 180);
        expect(under.closest("[data-revealed][inert]")).not.toBeNull();
        send("move", 400);
        send("end", 400);
        expect(under.closest("[data-revealed], [inert]")).toBeNull();
      } finally {
        document.elementFromPoint = hit;
      }
    };
    const shortcut = () => fireEvent.keyDown(document, { key: "k", metaKey: true });
    render(<QueryClientProvider client={new QueryClient()}><Workspace /></QueryClientProvider>);
    const catalog = screen.getByRole("searchbox");
    fireEvent.click(screen.getByRole("button", { name: "ASMR.ONE 列表" }));
    const playlist = await screen.findByRole("button", { name: /雨声合集/ });
    const directory = screen.getByRole("searchbox", { name: "搜索播放列表" });
    shortcut();
    expect(directory).toHaveFocus();
    fireEvent.change(directory, { target: { value: "雨声" } });
    fireEvent.click(playlist);
    const card = await screen.findByRole("button", { name: "选择作品 作品 1" });
    shortcut();
    expect(screen.getByRole("searchbox", { name: "搜索此播放列表" })).toHaveFocus();
    fireEvent.click(card);
    back(screen.getByRole("heading", { name: "作品详情" }), card);
    expect(card).toHaveFocus();
    expect(requests()).toHaveLength(1);
    back(card, playlist);
    expect(playlist).toHaveFocus();
    shortcut();
    expect(directory).toHaveFocus();
    expect(directory).toHaveValue("雨声");
    back(playlist, catalog);
    shortcut();
    expect(catalog).toHaveFocus();
  });

  it("retains cached lists and exposes re-login when synchronization is rejected", async () => {
    vi.mocked(window.dlsitePlayer!.invoke).mockImplementation(async (channel) => {
      if (channel === channels.asmrPlaylistsGet) return snapshot;
      throw new Error("KIKOERU_ERROR:auth_required:登录已失效，请重新登录。");
    });
    const { props } = setup();
    expect(await screen.findByRole("alert")).toHaveTextContent("已保留上次同步的列表");
    expect(screen.getByRole("button", { name: /睡前收藏/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重新登录 ASMR.ONE" }));
    expect(props.onLogin).toHaveBeenCalledOnce();
  });

  it("does not show a previous account's cached lists or selection after changing accounts", async () => {
    const { rerenderProps } = setup();
    fireEvent.click(await screen.findByRole("button", { name: /睡前收藏/ }));
    await screen.findByRole("button", { name: "选择作品 林间小憩" });
    vi.mocked(window.dlsitePlayer!.invoke).mockImplementation(async () => ({ username: "bob", playlists: [], syncedAt: "2026-11-05T08:00:00.000Z" }));
    rerenderProps({ username: "bob" });
    await waitFor(() => expect(screen.getByText("还没有这类播放列表")).toBeTruthy());
    expect(screen.queryByText("睡前收藏")).toBeNull();
    expect(screen.queryByRole("button", { name: "选择作品 林间小憩" })).toBeNull();
  });

  it.each([false, true])("移除最后一项后可继续添加到其他列表，Tauri %s", async isTauri => {
    window.dlsitePlayer.isTauri = isTauri;
    let mine = true;
    let other = false;
    const choices = () => [
      { id: "mine", name: "睡前收藏", included: mine, workCount: Number(mine) },
      { id: "other", name: "通勤", included: other, workCount: Number(other) },
    ];
    const invoke = vi.fn(async (channel: string, input?: unknown) => {
      if (channel === channels.asmrPlaylistsMemberships) return choices();
      if (channel === channels.asmrPlaylistsSetMembership) {
        const { playlistId, included } = input as AsmrMembershipChange;
        if (playlistId === "mine") mine = included;
        else other = included;
        return choices();
      }
      if (channel === channels.asmrPlaylistsWorks) {
        return { items: mine ? [work] : [], currentPage: 1, pageSize: 48, totalCount: Number(mine), totalPages: 1 };
      }
      return { ...snapshot, playlists: choices().map((row) => ({ ...row, owned: true, liked: false })) };
    });
    window.dlsitePlayer.invoke = invoke as typeof window.dlsitePlayer.invoke;
    setup();
    fireEvent.click(await screen.findByRole("button", { name: /睡前收藏/ }));
    fireEvent.click(await screen.findByRole("button", { name: "将 林间小憩 加入 ASMR.ONE 播放列表" }));
    const first = await screen.findByRole("checkbox", { name: "睡前收藏" });
    expect(first).toBeChecked();
    expect(invoke).toHaveBeenCalledWith(channels.asmrPlaylistsMemberships, { rootId: 3, username: "alice", workId: 12 });
    fireEvent.click(first);
    await waitFor(() => expect(screen.queryByRole("button", { name: "选择作品 林间小憩" })).toBeNull());
    expect(screen.getByText("这个播放列表还是空的")).toBeVisible();
    expect(first).not.toBeChecked();
    const second = screen.getByRole("checkbox", { name: "通勤" });
    fireEvent.click(second);
    await waitFor(() => expect(second).toBeChecked());
    expect(invoke).toHaveBeenCalledWith(channels.asmrPlaylistsSetMembership,
      { rootId: 3, username: "alice", workId: 12, playlistId: "other", included: true });
    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    fireEvent.click(screen.getByRole("button", { name: "全部播放列表" }));
    expect(await screen.findByRole("button", { name: /睡前收藏 0 部作品/ })).toBeVisible();
    expect(await screen.findByRole("button", { name: /通勤 1 部作品/ })).toBeVisible();
  });

  it("does not retain a failed checkbox change, retry the write or expose the editor to a new account", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === channels.asmrPlaylistsMemberships) return [{ id: "mine", name: "睡前收藏", workCount: 0, included: false }];
      if (channel === channels.asmrPlaylistsSetMembership) throw new Error("KIKOERU_ERROR:offline:网络中断");
      if (channel === channels.asmrPlaylistsWorks) return { items: [work], currentPage: 1, totalPages: 1 };
      return snapshot;
    });
    window.dlsitePlayer.invoke = invoke as typeof window.dlsitePlayer.invoke;
    const { rerenderProps } = setup();
    fireEvent.click(await screen.findByRole("button", { name: /睡前收藏/ }));
    fireEvent.click(await screen.findByRole("button", { name: "将 林间小憩 加入 ASMR.ONE 播放列表" }));
    const checkbox = await screen.findByRole("checkbox", { name: "睡前收藏" });
    fireEvent.click(checkbox);
    expect(await screen.findByRole("alert")).toHaveTextContent("网络中断");
    expect(checkbox).not.toBeChecked();
    expect(invoke.mock.calls.filter(([channel]) => channel === channels.asmrPlaylistsSetMembership)).toHaveLength(1);
    rerenderProps({ username: "bob" });
    expect(screen.queryByRole("dialog")).toBeNull();
    rerenderProps({ username: "alice" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("returns to the previous page after the final work on page two is removed", async () => {
    sessionStorage.setItem("asmr.playlists.selection:alice", JSON.stringify({ id: "mine", page: 2, filter: "owned" }));
    const invoke = vi.fn(async (channel: string, input?: unknown) => {
      if (channel !== channels.asmrPlaylistsWorks) return snapshot;
      const { page } = input as { page: number };
      return { items: page === 2 ? [] : [work], currentPage: page, pageSize: 48, totalCount: 48, totalPages: 1 };
    });
    window.dlsitePlayer.invoke = invoke as typeof window.dlsitePlayer.invoke;
    setup();
    expect(await screen.findByRole("button", { name: "选择作品 林间小憩" })).toBeVisible();
    expect(invoke).toHaveBeenCalledWith(channels.asmrPlaylistsWorks, expect.objectContaining({ page: 1, playlistId: "mine" }));
  });

  it("restores the current playlist after returning from work details", async () => {
    const first = setup();
    fireEvent.click(await screen.findByRole("button", { name: /睡前收藏/ }));
    await screen.findByRole("button", { name: "选择作品 林间小憩" });
    first.unmount();
    setup();
    await screen.findByRole("button", { name: "选择作品 林间小憩" });
    expect(screen.getByRole("heading", { name: "睡前收藏" })).toBeTruthy();
  });
});
