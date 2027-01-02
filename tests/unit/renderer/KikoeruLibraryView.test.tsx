import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  KikoeruLibraryView,
  type KikoeruLibraryViewProps,
} from "../../../src/renderer/components/KikoeruLibraryView";
import { DesktopContextMenus } from "../../../src/renderer/components/DesktopContextMenus";
import { FavoriteContext } from "../../../src/renderer/components/WorkFavorites";
import { getWorkTiming } from "../../../src/renderer/components/workMetadata";
import type { LibraryRootSummary, LibraryWorkSummary } from "../../../src/shared/types";

const root: LibraryRootSummary = {
  id: 7,
  type: "kikoeru",
  path: "http://nas.example.test:8080",
  name: "绿联 NAS",
  workDirectoryDepth: 1,
  status: "available",
  lastScannedAt: "2026-07-16T08:00:00.000Z",
  lastSeenAt: "2026-07-16T08:10:00.000Z",
  lastError: null,
  workCount: 1904,
};

const works: LibraryWorkSummary[] = [
  {
    id: "kikoeru:7:1000000",
    sourceType: "dlsite",
    externalId: "1000000",
    rjCode: "RJ01000000",
    workKind: "folder",
    language: "ja",
    creator: "月見坂レコード",
    title: "月下旅人",
    coverPath: null,
    audioCount: 4,
    imageCount: 2,
    videoCount: 0,
    hasSubtitles: true,
    progress: 0.32,
    mediaFiles: [],
    subtitleFiles: [],
    metadataJson: {
      circle: { name: "月見坂レコード" },
      vas: [{ name: "真白ゆきの" }, { name: "逢坂ひより" }],
      tags: [{ id: 1, name: "治愈" }, { id: 2, name: "旅行" }, { id: 3, name: "ASMR" }],
      memo: { duration: 5_742 },
      release: "2026-10-31",
      lyric_status: "complete",
      created_at: "2026-11-04",
      rate_average_2dp: 4.7,
    },
  },
  {
    id: "kikoeru:7:1000001",
    sourceType: "dlsite",
    externalId: "1000001",
    rjCode: "RJ01000001",
    workKind: "folder",
    language: "ja",
    creator: "ひだまりラボ",
    title: "午后小憩",
    coverPath: "https://example.test/cover.jpg",
    audioCount: 8,
    imageCount: 1,
    videoCount: 0,
    hasSubtitles: false,
    progress: 0,
    mediaFiles: [],
    subtitleFiles: [],
    metadataJson: null,
  },
];

function renderView(overrides: Partial<KikoeruLibraryViewProps> = {}) {
  const props: KikoeruLibraryViewProps = {
    root,
    works,
    totalCount: 1904,
    currentPage: 2,
    totalPages: 39,
    searchQuery: "",
    onSearchQueryChange: vi.fn(),
    onOpenDetails: vi.fn(),
    ...overrides,
  };

  return { props, ...render(<KikoeruLibraryView {...props} />) };
}

describe("KikoeruLibraryView", () => {
  it.each(["kikoeru", "asmr"] as const)("%s 失去授权时隐藏旧作品，直接引导登录", sourceScope => {
    const onConfigureServer = vi.fn();
    const onOpenAsmrAccount = vi.fn();
    const onRetry = vi.fn();
    renderView({ sourceScope, authRequired: true, onConfigureServer, onOpenAsmrAccount, onRetry });
    expect(screen.queryByText("月下旅人")).toBeNull();
    expect(screen.queryByRole("searchbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重新登录" }));
    expect(sourceScope === "asmr" ? onOpenAsmrAccount : onConfigureServer).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
  });

  it.each(["asmr", "kikoeru"] as const)("%s 作品手动刷新有反馈，失败不误报成功", async sourceScope => {
    const onRetry = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    renderView({ sourceScope, onRetry, scrollFeed: {resetKey: "a", loading: false, hasMore: false, error: null, loadMore: vi.fn()} });
    const refresh = screen.getByRole("button", { name: "刷新作品" });
    fireEvent.click(refresh);
    expect(refresh).toBeDisabled();
    expect(screen.getByText("正在刷新…")).toBeVisible();
    expect(await screen.findByText("已刷新")).toBeVisible();
    fireEvent.click(refresh);
    expect(await screen.findByText("刷新失败")).toBeVisible();
    expect(screen.queryByText("已刷新")).toBeNull();
    expect(refresh).toBeEnabled();
  });

  it.each(["asmr", "kikoeru"] as const)("%s 仅在搜索生效后解除旧刷新锁，迟到结果不覆盖新的反馈", async sourceScope => {
    let finish!: (ok: boolean) => void;
    const first = new Promise<boolean>(resolve => { finish = resolve; });
    const onRetry = vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce(true);
    const scrollFeed = { resetKey: "a", committedSearch: "", loading: false, hasMore: false, error: null, loadMore: vi.fn() };
    const { props, rerender } = renderView({ sourceScope, scrollFeed, onRetry });
    const refresh = screen.getByRole("button", { name: "刷新作品" });
    fireEvent.click(refresh);
    rerender(<KikoeruLibraryView {...props} searchQuery="海" scrollFeed={{ ...scrollFeed, pending: "typing" }} />);
    expect(screen.getByText("正在刷新…")).toBeVisible();
    const next = { ...scrollFeed, resetKey: "b", committedSearch: "海" };
    rerender(<KikoeruLibraryView {...props} searchQuery="海" scrollFeed={next} />);
    expect(refresh).toBeEnabled();
    expect(screen.queryByText("正在刷新…")).toBeNull();
    fireEvent.click(refresh);
    expect(await screen.findByText("已刷新")).toBeVisible();
    rerender(<KikoeruLibraryView {...props} searchQuery="海" scrollFeed={{ ...next, resetKey: "refreshed" }} />);
    await act(async () => finish(false));
    expect(screen.getByText("已刷新")).toBeVisible();
    expect(screen.queryByText("刷新失败")).toBeNull();
  });

  it("已打开的右键菜单不能在搜索期间操作旧卡片，恢复后可以正常收藏", async () => {
    const toggle = vi.fn(async () => {});
    const controls = { ids: new Set<string>(), toggle, disabled: false };
    const catalog = (pending?: "search") => <FavoriteContext.Provider value={controls}>
      <DesktopContextMenus />
      <KikoeruLibraryView root={root} works={works} searchQuery={pending ? "海" : ""} onOpenDetails={vi.fn()}
        scrollFeed={{ resetKey: "a", pending, loading: false, hasMore: false, error: null, loadMore: vi.fn() }} />
    </FavoriteContext.Provider>;
    const { rerender } = render(catalog());
    const card = screen.getByRole("button", { name: "选择作品 月下旅人" });
    fireEvent.contextMenu(card);
    rerender(catalog("search"));
    expect(card.closest("[inert]")).not.toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: "加入我喜欢的" })); });
    expect(toggle).not.toHaveBeenCalled();
    rerender(catalog());
    fireEvent.contextMenu(card);
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: "加入我喜欢的" })); });
    expect(toggle).toHaveBeenCalledWith(works[0], true);
  });

  it("搜索尚未生效时不归顶，搜索请求期间保留画面并禁止误点旧结果", () => {
    const position = { current: null };
    const scrollFeed = { resetKey: "active", position, loading: false, hasMore: false, error: null, loadMore: vi.fn() };
    const { props, rerender, container } = renderView({ scrollFeed, onRetry: vi.fn() });
    const list = container.querySelector<HTMLElement>(".fs-library-results")!;
    const first = screen.getByRole("button", { name: "选择作品 月下旅人" });
    list.scrollTop = 3900;
    fireEvent.scroll(list);
    rerender(<KikoeruLibraryView {...props} searchQuery="海" scrollFeed={{ ...scrollFeed, pending: "typing" }} />);
    expect(list.scrollTop).toBe(3900);
    rerender(<KikoeruLibraryView {...props} />);
    expect(list.scrollTop).toBe(3900);
    expect(screen.getByRole("button", { name: "选择作品 月下旅人" })).toBe(first);
    rerender(<KikoeruLibraryView {...props} searchQuery="海" scrollFeed={{ ...scrollFeed, pending: "search" }} />);
    expect(list.scrollTop).toBe(3900);
    expect(first).toBeInTheDocument();
    expect(list).toHaveAttribute("inert");
    expect(screen.getByText("正在搜索…")).toBeVisible();
    expect(screen.getByRole("button", { name: "刷新作品" })).toBeDisabled();
    rerender(<KikoeruLibraryView {...props} scrollFeed={{ ...scrollFeed, resetKey: "filtered", position: { current: null } }} />);
    expect(list).not.toHaveAttribute("inert");
    expect(list.scrollTop).toBe(0);
    rerender(<KikoeruLibraryView {...props} />);
    expect(list.scrollTop).toBe(3900);
  });

  it("滚动追加时可手动刷新，后台发现顺序变化时由用户决定是否查看", () => {
    const onRetry = vi.fn();
    const acceptUpdate = vi.fn();
    const scrollFeed = { resetKey: "active", loading: true, hasMore: true, error: null, loadMore: vi.fn() };
    const { props, rerender, container } = renderView({ scrollFeed, onRetry });
    fireEvent.click(screen.getByRole("button", { name: "刷新作品" }));
    expect(onRetry).toHaveBeenCalledOnce();
    const list = container.querySelector<HTMLElement>(".fs-library-results")!;
    list.scrollTop = 570;
    rerender(<KikoeruLibraryView {...props} scrollFeed={{ ...scrollFeed, loading: false, acceptUpdate }} />);
    expect(list.scrollTop).toBe(570);
    expect(acceptUpdate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "查看更新" }));
    expect(acceptUpdate).toHaveBeenCalledOnce();
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("点击重试只重试，点击连接提醒的图标或文字才确认", () => {
    const onRetry = vi.fn();
    const { props, rerender } = renderView({ onRetry, status: "ready", connectionStatus: "offline",
      requestedPage: 3, error: "网络超时。" });
    const popup = screen.getByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "重试第 3 页" }));
    expect(onRetry).toHaveBeenCalledOnce();
    expect(popup).toBeVisible();
    fireEvent.click(popup.querySelector("svg")!);
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(<KikoeruLibraryView {...props} error="连接失败。" />);
    fireEvent.click(screen.getByText(/连接失败。显示第 2 页缓存/));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it.each(["kikoeru", "asmr"] as const)("在 %s 下单击封面直达详情，保留返回位置，不显示预览栏或开关", sourceScope => {
    const returnPosition = { current: null };
    const onContinuePlay = vi.fn();
    const { props, container, unmount } = renderView({ sourceScope, returnPosition, onContinuePlay });
    expect(container.querySelector(".fs-work-grid.fs-grid")).toBeInTheDocument();
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(screen.queryByRole("button", { name: /作品预览/ })).toBeNull();
    container.querySelector(".fs-library-results")!.scrollTop = 240;
    fireEvent.click(screen.getByAltText("午后小憩 封面"));
    expect(props.onOpenDetails).toHaveBeenCalledExactlyOnceWith(works[1]);
    expect(onContinuePlay).not.toHaveBeenCalled();
    unmount();
    const returned = renderView({ sourceScope, returnPosition });
    expect(returned.container.querySelector(".fs-library-results")!.scrollTop).toBe(240);
    expect(screen.getByRole("button", { name: "选择作品 午后小憩" })).toHaveFocus();
  });

  it("toggles an active cover without restarting the track and plays a new selection", () => {
    const playback = { workId: works[0].id, playing: true, toggle: vi.fn() };
    const onContinuePlay = vi.fn();
    const { props, rerender } = renderView({ playback, onContinuePlay });
    fireEvent.click(screen.getByRole("button", { name: "暂停作品 月下旅人" }));
    rerender(<KikoeruLibraryView {...props} playback={{ ...playback, playing: false }} />);
    fireEvent.click(screen.getByRole("button", { name: "播放作品 月下旅人" }));
    expect(playback.toggle).toHaveBeenCalledTimes(2);
    expect(onContinuePlay).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "播放作品 午后小憩" }));
    expect(props.onOpenDetails).not.toHaveBeenCalled();
    expect(onContinuePlay).toHaveBeenCalledExactlyOnceWith(works[1]);
  });

  it("resets the results scroll on a page or filter change but preserves it during playback", () => {
    const { props, container, rerender } = renderView();
    const results = container.querySelector<HTMLElement>(".fs-library-results")!;
    results.scrollTop = 440;
    rerender(<KikoeruLibraryView {...props} playback={{ workId: works[0].id, playing: true, toggle: vi.fn() }} />);
    expect(results.scrollTop).toBe(440);
    rerender(<KikoeruLibraryView {...props} currentPage={3} />);
    expect(results.scrollTop).toBe(0);
    results.scrollTop = 280;
    rerender(<KikoeruLibraryView {...props} currentPage={3} searchQuery="旅人" />);
    expect(results.scrollTop).toBe(0);
  });

  it.each(["asmr", "kikoeru"] as const)("在 %s 中自动追加，保留滚动和详情返回位置，筛选或刷新后回到顶部", sourceScope => {
    const loadMore = vi.fn();
    const onRetry = vi.fn();
    const scrollFeed = { resetKey: "original", hasMore: true, loading: false, error: null, loadMore };
    const returnPosition = { current: null };
    const { props, container, rerender, unmount } = renderView({
      scrollFeed, sourceScope, returnPosition, onRetry, requestedPage: 1, works: works.slice(0, 1),
    });
    const results = container.querySelector<HTMLElement>(".fs-library-results")!;
    expect(screen.queryByLabelText("作品分页")).toBeNull();
    Object.defineProperties(results, { clientHeight: { value: 600 }, scrollHeight: { value: 1000 } });
    results.scrollTop = 360;
    fireEvent.scroll(results);
    fireEvent.scroll(results);
    expect(loadMore).toHaveBeenCalledTimes(1);
    // A buffered page can arrive without an intermediate loading render.
    rerender(<KikoeruLibraryView {...props} activeTags={[]} works={works} currentPage={3} />);
    expect(results.scrollTop).toBe(360);
    fireEvent.scroll(results);
    expect(loadMore).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "选择作品 午后小憩" }));
    unmount();
    const returned = renderView({ ...props, works });
    const restored = returned.container.querySelector<HTMLElement>(".fs-library-results")!;
    expect(restored.scrollTop).toBe(360);
    expect(screen.getByRole("button", { name: "选择作品 午后小憩" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "刷新作品" }));
    expect(onRetry).toHaveBeenCalledOnce();
    returned.rerender(<KikoeruLibraryView {...props} scrollFeed={{ ...scrollFeed, resetKey: "refresh" }} />);
    expect(restored.scrollTop).toBe(0);
  });

  it("追加失败时只在列表尾部重试，保留卡片和滚动位置", () => {
    const loadMore = vi.fn();
    const scrollFeed = { resetKey: "retry", hasMore: true, loading: false, error: "加载更多作品失败", loadMore };
    const { container, rerender, props } = renderView({ scrollFeed, requestedPage: 1 });
    const results = container.querySelector<HTMLElement>(".fs-library-results")!;
    results.scrollTop = 432;
    expect(screen.getByRole("button", { name: "选择作品 午后小憩" })).toBeVisible();
    expect(screen.queryByText(/第 .* 页缓存/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    expect(loadMore).toHaveBeenCalledOnce();
    rerender(<KikoeruLibraryView {...props} scrollFeed={{ ...scrollFeed, hasMore: false, error: null }} />);
    expect(screen.getByText("已显示全部作品")).toBeVisible();
    expect(results.scrollTop).toBe(432);
  });

  it("ASMR.ONE 首屏慢请求提示等待，标签超时给出原因和重试入口", () => {
    vi.useFakeTimers();
    try {
      const scrollFeed = { resetKey: "tag", hasMore: false, loading: true, error: null, loadMore: vi.fn() };
      const onRetry = vi.fn();
      const { props, rerender } = renderView({
        scrollFeed, status: "loading", sourceScope: "asmr", works: [], onRetry,
        activeTags: [{ id: 70, name: "示例标签" }],
      });
      expect(screen.queryByText(/响应较慢/)).toBeNull();
      act(() => vi.advanceTimersByTime(5000));
      expect(screen.getByText(/ASMR.ONE 响应较慢/)).toHaveAttribute("role", "status");
      rerender(<KikoeruLibraryView {...props} status="error" error="暂时无法连接 ASMR.ONE（HTTP 522）。"
        scrollFeed={{ ...scrollFeed, loading: false }} />);
      expect(screen.getByRole("alert")).toHaveTextContent("标签筛选请求超时（HTTP 522）");
      expect(screen.queryByText(/响应较慢/)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
      expect(onRetry).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps search shortcuts out of dialogs and respects IME composition on Escape", () => {
    const { props, rerender } = renderView({ searchQuery: "旅人" });
    const search = screen.getByRole("searchbox");
    fireEvent.keyDown(document, { key: "k", metaKey: true });
    expect(search).toHaveFocus();
    fireEvent.keyDown(search, { key: "Escape", isComposing: true });
    fireEvent.keyDown(search, { key: "Escape", keyCode: 229 });
    expect(props.onSearchQueryChange).not.toHaveBeenCalled();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(props.onSearchQueryChange).toHaveBeenCalledExactlyOnceWith("");
    rerender(<KikoeruLibraryView {...props} searchQuery="" />);
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search).not.toHaveFocus();
    rerender(<><KikoeruLibraryView {...props} /><div role="dialog" aria-modal="true" /></>);
    fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    expect(screen.getByRole("searchbox")).not.toHaveFocus();
  });

  it("移动端搜索时确认候选不收起键盘，普通回车才失焦", () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: true, platform: "ios" });
    try {
      const { props } = renderView({ searchQuery: "旅人", works: [] });
      const search = screen.getByRole("searchbox");
      search.focus();
      fireEvent.keyDown(search, { key: "Enter", isComposing: true });
      fireEvent.keyDown(search, { key: "Enter", keyCode: 229 });
      expect(search).toHaveFocus();
      expect(props.onSearchQueryChange).not.toHaveBeenCalled();
      fireEvent.keyDown(search, { key: "Enter" });
      expect(search).not.toHaveFocus();
    } finally { vi.unstubAllGlobals(); }
  });

  it("ASMR.ONE 只显示已连接，悬停可查看规范名称、自定义节点名或域名", () => {
    const node = { ...root, path: "https://api.asmr.one", name: "ASMR.one" };
    const { props, rerender } = renderView({ root: node, connectionStatus: "online" });
    expect(screen.getByText("已连接").closest('[role="status"]')).toHaveAttribute("title", "ASMR.ONE");
    for (const name of ["常用节点", "api.asmr.one"]) {
      rerender(<KikoeruLibraryView {...props} root={{ ...node, name }} />);
      expect(screen.getByText("已连接").closest('[role="status"]')).toHaveAttribute("title", name);
    }
  });

  it("exposes the ASMR title, account and playlists in the ASMR library", () => {
    const onOpenAsmrAccount = vi.fn();
    const onOpenAsmrPlaylists = vi.fn();
    const onConfigureServer = vi.fn();
    const { props, rerender } = renderView({ root: { ...root, path: "https://api.asmr-200.com" },
      onOpenAsmrAccount, onOpenAsmrPlaylists, onConfigureServer });
    expect(screen.getByRole("heading", { name: "ASMR.ONE" })).toBeInTheDocument();
    expect(screen.queryByLabelText("资料来源")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    fireEvent.click(screen.getByRole("button", { name: "在线列表" }));
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    expect(onConfigureServer).toHaveBeenCalledOnce();
    expect(onOpenAsmrAccount).toHaveBeenCalledOnce();
    expect(onOpenAsmrPlaylists).toHaveBeenCalledOnce();
    rerender(<KikoeruLibraryView {...props} asmrUsername="listener" />);
    expect(screen.getByRole("button", { name: "账号：listener" })).toBeTruthy();
    rerender(<KikoeruLibraryView {...props} root={root} />);
    expect(screen.queryByRole("button", { name: "账号：listener" })).toBeNull();
    expect(screen.queryByRole("button", { name: "在线列表" })).toBeNull();
  });
  it("offers an explicit first ASMR connection and shows errors in its own library", () => {
    const onRetry = vi.fn();
    const { rerender, props } = renderView({
      root: null, works: [], sourceScope: "asmr", status: "error", onRetry,
    });

    expect(screen.getByRole("heading", { name: "ASMR.ONE" })).toBeInTheDocument();
    expect(screen.getByText("尚未连接 ASMR.ONE")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "连接 ASMR.ONE 作品库" })).toBeVisible();
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "连接 ASMR.ONE" }));
    expect(onRetry).toHaveBeenCalledOnce();

    rerender(<KikoeruLibraryView {...props} status="loading" connectionStatus="checking" />);
    expect(screen.getByText("正在连接 ASMR.ONE")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "连接 ASMR.ONE" })).not.toBeInTheDocument();

    rerender(<KikoeruLibraryView {...props} error="连接超时，请稍后重试。" />);
    expect(screen.getByRole("alert")).toHaveTextContent("连接超时，请稍后重试。");
    expect(screen.getByRole("button", { name: "连接 ASMR.ONE" })).toBeEnabled();
  });

  it("renders the connected server, total count, cards, fallback cover and no progress overlay", () => {
    renderView();

    expect(screen.getByText("已连接到 绿联 NAS")).toBeInTheDocument();
    expect(screen.getByText("1,904 部作品")).toBeInTheDocument();
    expect(screen.getAllByText("月下旅人").length).toBeGreaterThan(0);
    expect(screen.getByText("月見坂レコード")).toBeInTheDocument();
    expect(screen.getAllByAltText("月下旅人 封面")[0]).toHaveAttribute("src", expect.stringContaining("icon-source"));
    expect(screen.queryByLabelText("播放进度 32%")).toBeNull();
    expect(document.querySelector(".fs-card-progress, .fs-inspector-progress, .recent-cover-progress")).toBeNull();
    const card = screen.getByRole("button", { name: "选择作品 月下旅人" });
    expect(card.querySelector(".fs-cover-frame")).not.toHaveTextContent("月見坂レコード");
    expect(card.querySelector(".fs-work-card-copy small")).toHaveTextContent("月見坂レコード");
    expect(card.querySelector(".work-cover-facts .work-voice-badge")).toHaveTextContent("真白ゆきの、逢坂ひより");
    expect(card.querySelector(".work-cover-facts .work-code-badge")).toHaveTextContent("RJ01000000");
    expect(card).not.toHaveTextContent("2026-10-31");
    expect(card.querySelector(".work-duration-badge")).toHaveTextContent("1:35:42");
    expect(card.querySelector(".fs-caption-badge")).toBeInTheDocument();
  });

  it.each([
    { externalId: "1000020", rjCode: null, metadataJson: null, expected: "RJ01000020" },
    { externalId: "12345", rjCode: null, metadataJson: null, expected: "RJ012345" },
    { externalId: "1000021", rjCode: "RJ01000021", metadataJson: null, expected: "RJ01000021" },
    { externalId: "1000020", rjCode: null, metadataJson: { product_id: "BJ012345" }, expected: "BJ012345" },
  ])("shows the native work code on the card ($expected)", ({ expected, ...fields }) => {
    const work = { ...works[0], sourceType: "kikoeru" as const, ...fields };
    renderView({ works: [work] });
    expect(screen.getByRole("button", { name: "选择作品 月下旅人" }).querySelector(".work-code-badge")).toHaveTextContent(expected);
  });

  it.each([
    { metadata: { release: "2026-09-26", totalDurationMs: 0, durationMs: 7_188_128 }, date: "2026-09-26", duration: "1:59:48" },
    { metadata: { release: "2026-10-31T23:00:00-08:00", durationMs: 7_957_000, memo: { duration: { "track.mp3": 7957 } } }, date: "2026-10-31", duration: "2:12:37" },
    { metadata: { release: "2024/2/29", memo: { totalDuration: 125.5 } }, date: "2024-02-29", duration: "2:06" },
    { metadata: { release: "2026-02-30", created_at: "2026-11-04", durationMs: null }, date: null, duration: null },
    { metadata: null, date: null, duration: null },
  ])("保留源日期，封面只展示已有的编号和时长，缺少声优时省略整行 ($date, $duration)", ({ metadata, date, duration }) => {
    const work = { ...works[0], metadataJson: metadata };
    expect(getWorkTiming(work).releaseDate).toBe(date);
    renderView({ works: [work] });
    const card = screen.getByRole("button", { name: "选择作品 月下旅人" });
    expect(card.querySelector("time, .work-voice-badge")).toBeNull();
    expect(card.querySelector(".work-cover-facts .work-code-badge")).toHaveTextContent("RJ01000000");
    if (duration) expect(card.querySelector(".work-duration-badge")).toHaveTextContent(duration);
    else expect(card.querySelector(".work-duration-badge")).toBeNull();
  });

  it.each(["kikoeru", "asmr"] as const)("shows the tag picker instead of view toggles on %s", sourceScope => {
    const { container } = renderView({ sourceScope });
    expect(container.querySelector(".fs-work-grid.fs-grid")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "视图方式" })).toBeNull();
    expect(screen.getByRole("button", { name: "标签" })).toBeVisible();
  });

  it("forwards search, filter, pagination, and card selection interactions", () => {
    const onSearchQueryChange = vi.fn();
    const onSortModeChange = vi.fn();
    const onSubtitleFilterChange = vi.fn();
    const onSourceScopeChange = vi.fn();
    const onPageChange = vi.fn();
    const onOpenDetails = vi.fn();
    renderView({
      onOpenDetails,
      onPageChange,
      onSearchQueryChange,
      onSortModeChange,
      onSourceScopeChange,
      onSubtitleFilterChange,
    });

    fireEvent.change(screen.getByRole("searchbox", { name: "搜索作品、社团、声优或标签" }), {
      target: { value: "ASMR" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "排序" }), { target: { value: "rating" } });
    fireEvent.click(screen.getByRole("button", { name: "仅看字幕", pressed: false }));
    fireEvent.click(screen.getByRole("button", { name: "本地" }));
    fireEvent.click(screen.getByRole("button", { name: "最近播放" }));
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    fireEvent.click(screen.getByRole("button", { name: "选择作品 午后小憩" }));

    expect(onSearchQueryChange).toHaveBeenCalledWith("ASMR");
    expect(onSortModeChange).toHaveBeenCalledWith("rating");
    expect(onSubtitleFilterChange).toHaveBeenCalledWith("with");
    expect(onSourceScopeChange).toHaveBeenCalledWith("local");
    expect(onSourceScopeChange).toHaveBeenCalledWith("recent");
    expect(screen.queryByRole("button", { name: /^全部$/ })).not.toBeInTheDocument();
    expect(onPageChange).toHaveBeenCalledWith(3);
    expect(onOpenDetails).toHaveBeenCalledExactlyOnceWith(works[1]);
  });

  it("exposes a clearable active tag after returning from details", () => {
    const onTagFilterChange = vi.fn();
    const { rerender, props } = renderView({ onTagFilterChange });

    rerender(
      <KikoeruLibraryView
        {...props}
        activeTags={[{ id: 3, name: "ASMR" }]}
        onTagFilterChange={onTagFilterChange}
      />,
    );

    expect(screen.getByLabelText("当前标签筛选")).toHaveTextContent("ASMR");
    fireEvent.click(screen.getByRole("button", { name: "清除标签筛选 ASMR" }));
    expect(onTagFilterChange).toHaveBeenLastCalledWith([]);
  });

  it.each(["kikoeru", "asmr"] as const)("%s 手机搜索栏可直接开关仅看字幕，空结果时也能取消", sourceScope => {
    vi.stubGlobal("dlsitePlayer", { isMobile: true, platform: "ios" });
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    try {
      const onSubtitleFilterChange = vi.fn();
      const { rerender, props } = renderView({ sourceScope, onSubtitleFilterChange });
      expect(screen.getByRole("button", { name: "筛选和排序" })).toHaveAttribute("aria-expanded", "false");
      expect(screen.getByRole("searchbox", { name: "搜索作品、社团、声优或标签" })).toHaveAttribute("placeholder", "搜索作品");
      const toggle = screen.getByRole("button", { name: "仅看字幕", pressed: false });
      expect(toggle).toBeVisible();
      fireEvent.click(toggle);
      expect(onSubtitleFilterChange).toHaveBeenCalledExactlyOnceWith("with");

      rerender(<KikoeruLibraryView {...props} works={[]} totalCount={0} subtitleFilter="with" />);
      expect(screen.getByText("没有符合条件的带字幕作品")).toBeVisible();
      expect(screen.queryByText("作品库还是空的")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "取消仅看字幕" }));
      expect(onSubtitleFilterChange).toHaveBeenLastCalledWith("all");
      fireEvent.click(screen.getByRole("button", { name: "仅看字幕", pressed: true }));
      expect(onSubtitleFilterChange).toHaveBeenLastCalledWith("all");
      fireEvent.click(screen.getByRole("button", { name: "筛选和排序" }));
      expect(screen.getByRole("combobox", { name: "排序" })).toBeVisible();
      expect(screen.queryByRole("combobox", { name: "字幕筛选" })).not.toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["kikoeru", "asmr"] as const)("%s 按可见高度和实际列数补齐整行占位，加载结束后停止监听", sourceScope => {
    // The shared catalog header can register an independent ResizeObserver.
    // Trigger and verify the observer attached to the loading grid itself.
    const observers = new Map<Element, { resize: () => void; disconnect: () => void }>();
    vi.stubGlobal("ResizeObserver", class {
      constructor(readonly resize: () => void) {}
      observe(element: Element) { observers.set(element, this); }
      disconnect = vi.fn();
    });
    try {
      const { props, rerender } = renderView({ sourceScope, status: "loading" });
      const grid = screen.getByLabelText("正在加载作品");
      const card = grid.firstElementChild!;
      expect(observers.has(grid)).toBe(true);
      const { resize, disconnect } = observers.get(grid)!;
      card.getBoundingClientRect = () => new DOMRect(0, 0, 220, 220);
      grid.style.rowGap = "20px";
      for (const [columns, height, count] of [[6, 770, 24], [6, 720, 18], [4, 470, 8]]) {
        grid.style.gridTemplateColumns = Array(columns).fill("220px").join(" ");
        grid.getBoundingClientRect = () => new DOMRect(0, 0, columns * 220, height);
        act(() => resize());
        expect(screen.getAllByTestId("work-skeleton")).toHaveLength(count);
      }
      rerender(<KikoeruLibraryView {...props} status="ready" />);
      expect(disconnect).toHaveBeenCalledOnce();
      expect(screen.queryByTestId("work-skeleton")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders offline, loading, main error, and empty result states", () => {
    const onRetry = vi.fn();
    const { rerender, props } = renderView({
      connectionStatus: "offline",
      status: "loading",
    });

    expect(screen.getByText("绿联 NAS 离线")).toBeInTheDocument();
    expect(screen.getByLabelText("正在加载作品")).toBeInTheDocument();

    rerender(
      <KikoeruLibraryView
        {...props}
        error="无法访问 nas.example.test"
        onRetry={onRetry}
        status="error"
      />,
    );
    expect(screen.getByRole("alert", { name: "" })).toHaveTextContent("无法访问 nas.example.test");
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    expect(onRetry).toHaveBeenCalledOnce();

    rerender(
      <KikoeruLibraryView
        {...props}
        searchQuery="不存在的作品"
        status="ready"
        works={[]}
      />,
    );
    expect(screen.getByText("没有找到匹配的作品")).toBeInTheDocument();
  });
});
