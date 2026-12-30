import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import { AsmrPlaylistsView, type AsmrPlaylistsViewProps } from "../../../src/renderer/components/AsmrPlaylistsView";
import { AsmrPlaylistEditor } from "../../../src/renderer/components/AsmrPlaylistEditor";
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

  it("Mac 触控板从详情逐层右滑回歌单、目录和作品库，只有可见层响应 ⌘K", async () => {
    const requests = tauriWorks(false, () => playlistPage(1, 12, 1));
    window.dlsitePlayer.platform = "darwin";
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
        act(() => route([150, 200, -10, "start"]));
        act(() => route([150, 200, -180, "move"]));
        expect(under.closest("[data-revealed][inert]")).not.toBeNull();
        act(() => route([150, 200, -400, "end"]));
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
    expect(shortcut()).toBe(true);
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
