import { act, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { savePageSize } from "../../../src/renderer/hooks/useLibraryPageSize";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLibraryPositions, LibraryGrid } from "../../../src/renderer/components/LibraryGrid";
import type { WorkSummary } from "../../../src/renderer/components/types";
import type { LibraryRootSummary } from "../../../src/shared/types";

const works: WorkSummary[] = [
  {
    id: "dlsite:RJ01000001",
    sourceType: "dlsite",
    externalId: "RJ01000001",
    rjCode: "RJ01000001",
    workKind: "folder",
    language: "ja",
    creator: "サンプルサークル",
    title: "サンプル音声",
    coverPath: null,
    rootPaths: ["/Volumes/DLsite/RJ01000001"],
    audioCount: 2,
    imageCount: 3,
    videoCount: 1,
    hasSubtitles: true,
    progress: 0.2,
    mediaFiles: [],
    subtitleFiles: [],
    metadataJson: {
      circle: "メタサークル",
      voiceActors: ["声優A"],
      genres: ["ASMR", "舔耳", "低语", "治愈", "双声道"],
      release: "2026-09-26",
      totalDurationMs: 7_188_128,
    },
  },
];

const localRoots: LibraryRootSummary[] = [
  {
    id: 1,
    type: "local",
    path: "/Volumes/Local",
    name: "Local",
    workDirectoryDepth: 1,
    status: "available",
    lastScannedAt: null,
    lastSeenAt: null,
    lastError: null,
    workCount: 8,
  },
];

const dlsiteRoots: LibraryRootSummary[] = [
  {
    id: 2,
    type: "dlsite",
    path: "/Volumes/DLsite",
    name: "DLsite",
    workDirectoryDepth: 1,
    status: "unreachable",
    lastScannedAt: null,
    lastSeenAt: null,
    lastError: "ENOENT",
    workCount: 12,
  },
];

describe("LibraryGrid", () => {
  afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  describe.each([false, true])("Tauri 连续浏览（移动端 %s）", isMobile => {
    const items = Array.from({ length: 29 }, (_, i) => ({
      ...works[0], id: String(i), title: "作品" + String(i).padStart(2, "0"), metadataJson: {},
    }));
    const props = { works: items, onSearchQueryChange: vi.fn(), onSelectWork: vi.fn(), searchQuery: "" };
    function setup() {
      vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile });
      savePageSize("12");
    }
    function measure(container: HTMLElement) {
      const list = container.querySelector<HTMLElement>(".local-library-body")!;
      const cards = () => list.querySelectorAll(".work-card-main");
      Object.defineProperties(list, {
        clientHeight: { value: 400 },
        scrollHeight: { get: () => cards().length * 200 },
      });
      const approach = () => {
        list.scrollTop = list.scrollHeight - 3 * list.clientHeight;
        fireEvent.scroll(list);
      };
      return { list, cards, approach };
    }

    it.each(["recent", "favorites", "library", "collection"] as const)("%s 在距底部两屏时追加并保持原卡片、位置和顺序", view => {
      setup();
      const collection = view === "collection";
      const { container } = render(<LibraryGrid {...props} mode={collection ? "library" : view}
        collections={collection ? [{ id: 1, name: "收藏夹", workIds: items.map(item => item.id) }] : []}
        activeCollectionId={collection ? 1 : null} />);
      const { list, cards, approach } = measure(container);
      expect(screen.queryByLabelText("作品分页")).toBeNull();
      expect(cards()).toHaveLength(12);
      const first = cards()[0];
      approach();
      expect(cards()).toHaveLength(24);
      expect(list.scrollTop).toBe(1200);
      expect(cards()[0]).toBe(first);
      approach();
      expect(Array.from(cards(), card => card.getAttribute("aria-label"))).toEqual(items.map(item => "打开作品 " + item.title));
      expect(screen.getByText("已显示全部作品")).toBeVisible();
    });

    it("详情返回恢复已追加的范围和焦点，搜索及调整批量大小后从头开始", () => {
      setup();
      const returnPosition = { current: null };
      const view = <StrictMode><LibraryGrid {...props} mode="favorites" returnPosition={returnPosition} /></StrictMode>;
      const first = render(view);
      const { cards, approach } = measure(first.container);
      approach();
      approach();
      fireEvent.click(cards()[19]);
      first.unmount();
      const reopened = render(view);
      const restored = measure(reopened.container);
      expect(restored.list.scrollTop).toBe(3600);
      expect(restored.cards()).toHaveLength(29);
      expect(restored.cards()[19]).toHaveFocus();
      reopened.rerender(<StrictMode><LibraryGrid {...props} mode="favorites" returnPosition={returnPosition} searchQuery="作品" /></StrictMode>);
      expect(restored.cards()).toHaveLength(12);
      expect(restored.list.scrollTop).toBe(0);
      restored.approach();
      expect(restored.cards()).toHaveLength(24);
      act(() => savePageSize("20"));
      expect(restored.cards()).toHaveLength(20);
      expect(restored.list.scrollTop).toBe(0);
    });

    it("切换本机、最近、喜欢、离线和不同自建列表，分别恢复批次及位置", () => {
      setup();
      const positions = createLibraryPositions();
      const collections = [1, 2].map(id => ({ id, name: "收藏夹" + id, workIds: items.map(item => item.id) }));
      const view = (mode: "library" | "recent" | "favorites" | "offline", activeCollectionId: number | null = null,
        libraryRoots = localRoots) => <LibraryGrid {...props} positions={positions} mode={mode} libraryRoots={libraryRoots}
        activeCollectionId={activeCollectionId} collections={collections} />;
      const first = render(view("library"));
      const { list, cards, approach } = measure(first.container);
      approach();
      expect(cards()).toHaveLength(24);
      for (const [index, page] of [view("recent"), view("favorites"), view("offline"), view("library", 1),
        view("library", 2), view("library", null, [{ ...localRoots[0], path: "/other" }])].entries()) {
        first.rerender(page);
        expect(list.scrollTop).toBe(0);
        expect(cards()).toHaveLength(12);
        fireEvent.scroll(list, { target: { scrollTop: 30 + index } });
      }
      first.rerender(view("recent"));
      expect(list.scrollTop).toBe(30);
      first.rerender(view("library", 1));
      expect(list.scrollTop).toBe(33);
      first.rerender(view("library"));
      expect(list.scrollTop).toBe(1200);
      expect(cards()).toHaveLength(24);
      first.unmount();
      const reopened = render(view("favorites"));
      expect(measure(reopened.container).list.scrollTop).toBe(31);
      reopened.rerender(view("offline"));
      expect(reopened.container.querySelector(".local-library-body")!.scrollTop).toBe(32);
    });

    it("清空临时搜索恢复原列表，搜索框继续持有焦点，失效的作品位置不再沿用", () => {
      setup();
      const view = (searchQuery: string, results: WorkSummary[]) => <LibraryGrid {...props}
        searchQuery={searchQuery} works={results} searchingFiles={!!searchQuery} />;
      const { container, rerender } = render(view("", items));
      const { list, cards, approach } = measure(container);
      approach();
      const search = screen.getByRole("searchbox");
      search.focus();
      rerender(view("海风", []));
      expect(list.scrollTop).toBe(0);
      expect(cards()).toHaveLength(0);
      rerender(view("", items));
      expect(list.scrollTop).toBe(1200);
      expect(cards()).toHaveLength(24);
      expect(search).toHaveFocus();
      rerender(view("另一个关键词", [items[1]]));
      rerender(view("", items.map(item => ({ ...item, id: "new-" + item.id }))));
      expect(list.scrollTop).toBe(0);
      expect(cards()).toHaveLength(12);
    });

    it("存储不可用也记住本机排序，后台扫描不拖住已更新的收藏列表", () => {
      setup();
      const view = (mode: "library" | "favorites", works = items) => <LibraryGrid {...props} mode={mode}
        works={works} isScanning />;
      const { container, rerender } = render(view("library"));
      const { list, cards, approach } = measure(container);
      const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("denied"); });
      try {
        fireEvent.change(screen.getByLabelText("排序"), { target: { value: "media-desc" } });
      } finally {
        storage.mockRestore();
      }
      approach();
      rerender(view("favorites"));
      approach();
      rerender(view("library"));
      expect(screen.getByLabelText("排序")).toHaveValue("media-desc");
      expect(list.scrollTop).toBe(1200);
      expect(cards()).toHaveLength(24);
      rerender(view("favorites", items.slice(0, 20)));
      expect(list.scrollTop).toBe(1200);
      expect(cards()).toHaveLength(20);
    });

    it("文件名匹配尚未返回时等原作品出现，用户已滑动就尊重新位置", () => {
      setup();
      const view = (query: string, pending = false) => <LibraryGrid {...props}
        searchQuery={query} works={pending ? items.slice(1, 8) : items} searchingFiles={pending} />;
      const { container, rerender } = render(view("海风"));
      const { list, cards, approach } = measure(container);
      approach();
      rerender(view(""));
      rerender(view("海风", true));
      expect(list.scrollTop).toBe(0);
      rerender(view("海风"));
      expect(list.scrollTop).toBe(1200);
      expect(cards()).toHaveLength(24);
      rerender(view(""));
      rerender(view("海风", true));
      fireEvent.scroll(list, { target: { scrollTop: 115 } });
      rerender(view("海风"));
      expect(list.scrollTop).toBe(115);
      expect(cards()).toHaveLength(12);
    });

    it("相同关键词的大小写与空白变化不重置位置，历史只保留有限的轻量记录", () => {
      setup();
      const positions = createLibraryPositions();
      const view = (query: string) => <LibraryGrid {...props} works={items.slice(0, 1)}
        positions={positions} searchQuery={query} />;
      const { container, rerender } = render(view("Track"));
      const list = container.querySelector<HTMLElement>(".local-library-body")!;
      fireEvent.scroll(list, { target: { scrollTop: 20 } });
      rerender(view("  track   "));
      expect(list.scrollTop).toBe(20);
      for (let i = 0; i < 30; i++) {
        rerender(view(String(i)));
        fireEvent.scroll(list, { target: { scrollTop: 30 + i } });
      }
      expect(positions.pages.size).toBeLessThanOrEqual(24);
      rerender(view("track"));
      expect(list.scrollTop).toBe(0);
      rerender(view("29"));
      expect(list.scrollTop).toBe(59);
    });

    it("切换自建列表或排序后重新从第一批开始，批量收藏仍覆盖全部匹配项", () => {
      setup();
      const collections = [1, 2].map(id => ({ id, name: "收藏夹" + id, workIds: items.map(item => item.id) }));
      const onAddAllToCollection = vi.fn();
      const view = (id: number) => <LibraryGrid {...props} activeCollectionId={id}
        collections={collections} onAddAllToCollection={onAddAllToCollection} />;
      const { container, rerender } = render(view(1));
      const { list, cards, approach } = measure(container);
      approach();
      expect(cards()).toHaveLength(24);
      rerender(view(2));
      expect(cards()).toHaveLength(12);
      expect(list.scrollTop).toBe(0);
      approach();
      fireEvent.change(screen.getByLabelText("排序"), { target: { value: "media-desc" } });
      expect(cards()).toHaveLength(12);
      expect(list.scrollTop).toBe(0);
      fireEvent.click(screen.getByText("批量收藏 (29)"));
      fireEvent.click(screen.getByText("收藏夹1"));
      expect(onAddAllToCollection).toHaveBeenCalledWith(1, items);
    });

    it("文件名匹配迟到时保留打开菜单时的作品和数量，提交中防止重复操作", async () => {
      setup();
      let finish!: () => void;
      const onAddAllToCollection = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
      const matches = new Map(items.map(item => [item.id, { exactCode: false, score: 1 }]));
      const view = (results: WorkSummary[], pending = false) => <LibraryGrid {...props}
        works={results} searchQuery="作品" searchMatches={matches} searchingFiles={pending}
        collections={[{ id: 1, name: "睡前", workIds: [] }]} onAddAllToCollection={onAddAllToCollection} />;
      const { rerender } = render(view([items[9]], true));
      fireEvent.click(screen.getByText("批量收藏 (1)"));
      rerender(view(items));
      expect(screen.getByText("29 部匹配作品")).toBeVisible();
      expect(screen.getByText("批量收藏 (1)")).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByText("将 1 部作品加入")).toBeVisible();
      fireEvent.click(screen.getByText("睡前"));
      const busy = screen.getByText("正在收藏 (1)");
      expect(busy).toBeDisabled();
      fireEvent.click(busy);
      expect(screen.queryByText("睡前")).toBeNull();
      expect(onAddAllToCollection).toHaveBeenCalledExactlyOnceWith(1, [items[9]]);
      await act(async () => finish());
      fireEvent.click(screen.getByText("批量收藏 (29)"));
      expect(screen.getByText("将 29 部作品加入")).toBeVisible();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByText("睡前")).toBeNull();
    });
  });

  it("本机选定目录随同一资料库恢复，其他视图和新来源不继承目录筛选", () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    const positions = createLibraryPositions();
    const local = ["甲", "乙"].map(id => ({ ...works[0], id, title: id, rootPaths: [`/Volumes/Local/${id}/原声`] }));
    const view = (mode: "library" | "favorites", roots = localRoots) => <LibraryGrid mode={mode}
      positions={positions} libraryRoots={roots} works={local} onSelectWork={vi.fn()} searchQuery="" onSearchQueryChange={vi.fn()} />;
    const first = render(view("library"));
    fireEvent.click(screen.getByRole("button", { name: "筛选目录 甲" }));
    expect(screen.getAllByRole("button", { name: /^打开作品/ })).toHaveLength(1);
    first.rerender(view("favorites"));
    expect(screen.getAllByRole("button", { name: /^打开作品/ })).toHaveLength(2);
    first.unmount();
    const back = render(view("library"));
    expect(screen.getByRole("button", { name: "筛选目录 甲" })).toHaveAttribute("aria-pressed", "true");
    back.rerender(view("library", [{ ...localRoots[0], id: 2 }]));
    expect(screen.getAllByRole("button", { name: /^打开作品/ })).toHaveLength(2);
  });

  it("最近播放保持挂载时，设置变更立即重新分页", () => {
    savePageSize("40");
    const items=Array.from({length:48},(_,i)=>({...works[0],id:String(i)}));
    const {container}=render(<LibraryGrid mode="recent" works={items} onSelectWork={vi.fn()} searchQuery="" onSearchQueryChange={vi.fn()}/>);
    expect(container.querySelectorAll(".work-card-main")).toHaveLength(40);
    act(()=>savePageSize("12"));
    expect(container.querySelectorAll(".work-card-main")).toHaveLength(12);
  });

  it("待同步索引清除时不能同时刷新或添加来源", () => {
    render(<LibraryGrid mode="library" works={works} libraryRoots={localRoots} isClearingPendingMetadata
      onAddLibrary={vi.fn()} onRescan={vi.fn()} onSelectWork={vi.fn()} searchQuery="" onSearchQueryChange={vi.fn()}/>);
    expect(screen.getByTitle("重新扫描全部本地来源")).toBeDisabled();
  });

  it("翻页时优先请求前两行封面，其余仍延迟加载", () => {
    const items = Array.from({ length: 40 }, (_, i) => ({ ...works[0], id: String(i), coverPath: "/cover/" + i + ".jpg" }));
    const { container } = render(<LibraryGrid works={items} mode="library" onSelectWork={vi.fn()}
      onSearchQueryChange={vi.fn()} searchQuery="" />);
    const first = () => container.querySelectorAll('.work-card-main img[loading="eager"]');
    expect(first()).toHaveLength(8);
    const initial = first()[0].getAttribute("src");
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    expect(first()).toHaveLength(8);
    expect(first()[0].getAttribute("src")).not.toBe(initial);
    expect(container.querySelectorAll('.work-card-main img[loading="lazy"]')).toHaveLength(12);
  });

  it("我喜欢的按收藏时间翻页，从详情返回时恢复原页和滚动位置", () => {
    const props = {
      works: Array.from({ length: 35 }, (_, i) => ({ ...works[0], id: String(i), title: "作品" + i })),
      onSelectWork: vi.fn(), onSearchQueryChange: vi.fn(), returnPosition: { current: null },
    };
    const list = <LibraryGrid {...props} mode="favorites" searchQuery="" />;
    const first = render(list);
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    first.container.querySelector(".local-library-body")!.scrollTop = 134;
    fireEvent.click(screen.getByRole("button", { name: "打开作品 作品24" }));
    first.unmount();
    const reopened = render(list);
    expect(screen.getByRole("button", { name: "2" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "打开作品 作品24" })).toHaveFocus();
    expect(reopened.container.querySelector(".local-library-body")!.scrollTop).toBe(134);
    reopened.rerender(<LibraryGrid {...props} mode="favorites" searchQuery="作品" />);
    expect(screen.getByRole("button", { name: "1" })).toHaveAttribute("aria-current", "page");
  });

  it("offers a direct first import and keeps the search available for empty results", () => {
    const props = {
      works: [], onSelectWork: vi.fn(), onSearchQueryChange: vi.fn(), onAddLibrary: vi.fn(),
    };
    const { rerender } = render(<LibraryGrid {...props} mode="library" searchQuery="" />);
    expect(screen.queryByRole("searchbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "添加文件夹" }));
    expect(props.onAddLibrary).toHaveBeenCalledOnce();
    rerender(<LibraryGrid {...props} mode="library" searchQuery="没有匹配" />);
    expect(screen.getByRole("searchbox")).toHaveValue("没有匹配");
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(props.onSearchQueryChange).toHaveBeenCalledExactlyOnceWith("");
  });

  it("renders RJ cover cards and selects a work", () => {
    const onSelectWork = vi.fn();
    render(
      <LibraryGrid
        mode="dlsite"
        onSelectWork={onSelectWork}
        works={works}
        searchQuery=""
        onSearchQueryChange={vi.fn()}
      />,
    );

    expect(screen.getByText("RJ01000001")).toBeTruthy();
    expect(screen.getByLabelText("声优 声優A")).toHaveTextContent("声優A");
    expect(screen.queryByText("2026-09-26")).toBeNull();
    expect(screen.getByLabelText("作品总时长 1:59:48")).toBeInTheDocument();
    expect(screen.getByText("DLsite · 日文 · メタサークル")).toBeTruthy();
    expect(screen.getByTitle("有字幕")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "按声优筛选 声優A" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "按标签筛选 ASMR" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /サンプル音声/i }));
    expect(onSelectWork).toHaveBeenCalledExactlyOnceWith(works[0]);
  });

  it("shows cover progress only in recent playback", () => {
    const props = { works, onSelectWork: vi.fn(), searchQuery: "", onSearchQueryChange: vi.fn() };
    const { container, rerender } = render(<LibraryGrid {...props} mode="library" />);
    const line = () => container.querySelector(".recent-cover-progress");
    expect(line()).toBeNull();

    rerender(<LibraryGrid {...props} mode="recent" />);
    expect(line()?.parentElement).toHaveClass("cover");
    expect(line()).toHaveStyle({ width: "20%" });
    expect(screen.getByRole("button", { name: "打开作品 サンプル音声" })).toHaveAccessibleDescription("播放进度 20%");
    rerender(<LibraryGrid {...props} mode="recent" works={[{ ...works[0], progress: 1 }]} />);
    expect(line()).toHaveStyle({ width: "100%" });
    rerender(<LibraryGrid {...props} mode="recent" works={[{ ...works[0], progress: 0 }]} />);
    expect(line()).toBeNull();

    rerender(<LibraryGrid {...props} mode="library" activeCollectionId={1} collections={[{ id: 1, name: "通勤", workIds: [works[0].id] }]} />);
    expect(line()).toBeNull();
  });

  it("opens recent work details from metadata and the space between tags", () => {
    const onSelectWork = vi.fn();
    render(
      <LibraryGrid
        mode="recent"
        onSelectWork={onSelectWork}
        works={works}
        searchQuery=""
        onSearchQueryChange={vi.fn()}
      />,
    );

    const metadata = screen.getByText("DLsite").closest("small")!;
    expect(metadata).toHaveTextContent("DLsite · 日文 · メタサークル");
    for (const target of [
      screen.getByText("サンプル音声"),
      metadata,
      screen.getByLabelText("作品标签"),
    ]) {
      fireEvent.click(target);
      expect(onSelectWork).toHaveBeenCalledExactlyOnceWith(works[0]);
      onSelectWork.mockClear();
    }
  });

  it("filters by metadata tag when a tag chip is clicked", () => {
    const onSearchQueryChange = vi.fn();
    const onSelectWork = vi.fn();
    render(
      <LibraryGrid
        mode="dlsite"
        onSelectWork={onSelectWork}
        works={works}
        searchQuery=""
        onSearchQueryChange={onSearchQueryChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "按标签筛选 舔耳" }));

    expect(onSearchQueryChange).toHaveBeenCalledWith("舔耳");
    expect(onSelectWork).not.toHaveBeenCalled();
  });

  it("allows collection controls to act independently of opening a card", () => {
    const onSelectWork = vi.fn();
    const onAddToCollection = vi.fn();
    const onRemoveFromCollection = vi.fn();
    render(
      <LibraryGrid
        activeCollectionId={1}
        collections={[
          { id: 1, name: "通勤", workIds: [works[0].id] },
          { id: 2, name: "收藏", workIds: [] },
        ]}
        onSelectWork={onSelectWork}
        onAddToCollection={onAddToCollection}
        onRemoveFromCollection={onRemoveFromCollection}
        works={works}
        searchQuery=""
        onSearchQueryChange={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", { name: "管理列表 サンプル音声" });
    expect(screen.queryByLabelText("サンプル音声 加入列表")).not.toBeInTheDocument();
    fireEvent.click(trigger);
    const first = screen.getByRole("combobox", { name: "サンプル音声 加入列表" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "Escape" });
    expect(trigger).toHaveFocus();
    expect(first).not.toBeInTheDocument();
    fireEvent.click(trigger);
    const select = screen.getByRole("combobox", { name: "サンプル音声 加入列表" });
    fireEvent.click(select);
    fireEvent.change(select, { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "将 サンプル音声 加入所选列表" }));
    expect(select).not.toBeInTheDocument();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "从当前列表移除 サンプル音声" }));
    expect(onAddToCollection).toHaveBeenCalledExactlyOnceWith(2, works[0]);
    expect(onRemoveFromCollection).toHaveBeenCalledExactlyOnceWith(1, works[0]);
    expect(onSelectWork).not.toHaveBeenCalled();
  });

  it("shows metadata facets for quick tag, circle, and voice actor filtering", () => {
    const onSearchQueryChange = vi.fn();
    const facetedWorks: WorkSummary[] = [
      works[0],
      {
        ...works[0],
        id: "dlsite:RJ01000002",
        externalId: "RJ01000002",
        rjCode: "RJ01000002",
        title: "第二个作品",
        metadataJson: {
          circle: "メタサークル",
          voiceactors: ["声優B"],
          genre: ["ASMR", "催眠"],
        },
      },
    ];

    render(
      <LibraryGrid
        mode="dlsite"
        onSelectWork={vi.fn()}
        works={facetedWorks}
        searchQuery=""
        onSearchQueryChange={onSearchQueryChange}
      />,
    );

    expect(screen.getByText("热门标签")).toBeTruthy();
    expect(screen.getByText("社团")).toBeTruthy();
    expect(screen.getByText("声优")).toBeTruthy();
    expect(screen.getByRole("button", { name: "按热门标签筛选 ASMR" })).toHaveTextContent("ASMR 2");
    expect(screen.getByRole("button", { name: "按社团筛选 メタサークル" })).toHaveTextContent("メタサークル 2");
    expect(screen.getByRole("button", { name: "按声优筛选 声優A" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "按声优筛选 声優B" }));

    expect(onSearchQueryChange).toHaveBeenCalledWith("声優B");
  });

  it("sorts works by RJ code in Kikoeru mode", () => {
    const unsortedWorks: WorkSummary[] = [
      {
        ...works[0],
        id: "kikoeru:100002",
        externalId: "100002",
        rjCode: "RJ100002",
        title: "作品B",
      },
      {
        ...works[0],
        id: "kikoeru:100001",
        externalId: "100001",
        rjCode: "RJ100001",
        title: "作品A",
      },
    ];

    render(
      <LibraryGrid
        mode="kikoeru"
        onSelectWork={vi.fn()}
        works={unsortedWorks}
        searchQuery=""
        onSearchQueryChange={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("排序"), { target: { value: "rj-asc" } });
    expect(Array.from(document.querySelectorAll(".work-card strong")).map((node) => node.textContent)).toEqual([
      "作品A",
      "作品B",
    ]);
  });

  it("shows source panel and search in default library view", () => {
    render(
      <LibraryGrid
        onSelectWork={vi.fn()}
        works={works}
        searchQuery=""
        onSearchQueryChange={vi.fn()}
      />,
    );

    expect(screen.getByRole("heading", { name: "本地文件夹" })).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: "搜索作品" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^来源/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "一键同步元数据" })).toBeNull();
  });

  it("使用自建列表名称作为标题，并区分空列表和无搜索结果", () => {
    const props = {
      activeCollectionId: 1,
      collections: [{ id: 1, name: "通勤收藏", workIds: [] }],
      works: [],
      onSelectWork: vi.fn(),
      onSearchQueryChange: vi.fn(),
    };
    const { rerender } = render(<LibraryGrid {...props} searchQuery="" />);
    expect(screen.getByRole("heading", { name: "通勤收藏" })).toBeInTheDocument();
    expect(screen.getByText("这个列表还没有作品。")).toBeInTheDocument();

    rerender(<LibraryGrid {...props} searchQuery="未收藏的作品" />);
    expect(screen.getByText("0 部匹配作品")).toBeInTheDocument();
    expect(screen.getByText("没有匹配的作品。")).toBeInTheDocument();
  });

  it("shows a global pending-metadata cleanup action with the unfiltered count", () => {
    const onClearPendingMetadataWorks = vi.fn();
    const pendingWork: WorkSummary = {
      ...works[0],
      id: "local:root-1:folder:RJ01000002",
      sourceType: "local",
      rjCode: "RJ01000002",
      title: "搜索结果中的待同步作品",
      metadataJson: null,
    };

    render(
      <LibraryGrid
        onClearPendingMetadataWorks={onClearPendingMetadataWorks}
        onSelectWork={vi.fn()}
        pendingMetadataWorkCount={5}
        works={[pendingWork]}
        searchQuery="搜索结果"
        onSearchQueryChange={vi.fn()}
      />,
    );

    const button = screen.getByRole("button", { name: "清除待同步作品（5）" });
    expect(button).toHaveTextContent("清除待同步作品5");
    fireEvent.click(button);
    expect(onClearPendingMetadataWorks).toHaveBeenCalledWith(5);
  });

  it("only counts non-Kikoeru works with a real RJ code as pending", () => {
    const onClearPendingMetadataWorks = vi.fn();
    const pendingWork: WorkSummary = {
      ...works[0],
      id: "local:pending",
      sourceType: "local",
      rjCode: "RJ01000002",
      title: "真正待同步",
      metadataJson: null,
    };
    const plainWork: WorkSummary = {
      ...pendingWork,
      id: "local:plain",
      rjCode: null,
      title: "普通作品",
    };
    const blankRjWork: WorkSummary = {
      ...pendingWork,
      id: "local:blank-rj",
      rjCode: "   ",
      title: "空 RJ 作品",
    };
    const kikoeruWork: WorkSummary = {
      ...pendingWork,
      id: "kikoeru:pending",
      sourceType: "kikoeru",
      title: "Kikoeru 缓存",
    };

    const { container } = render(
      <LibraryGrid
        onClearPendingMetadataWorks={onClearPendingMetadataWorks}
        onSelectWork={vi.fn()}
        works={[plainWork, blankRjWork, kikoeruWork, pendingWork]}
        searchQuery=""
        onSearchQueryChange={vi.fn()}
      />,
    );

    const button = screen.getByRole("button", { name: "清除待同步作品（1）" });
    fireEvent.click(button);
    expect(onClearPendingMetadataWorks).toHaveBeenCalledWith(1);
    expect(container.querySelectorAll(".work-metadata-status.missing")).toHaveLength(1);
    expect(screen.getByLabelText("真正待同步元数据状态")).toHaveTextContent("待同步");
  });

  it("does not show pending cleanup without pending works or in recent view", () => {
    const { rerender } = render(
      <LibraryGrid
        onClearPendingMetadataWorks={vi.fn()}
        onSelectWork={vi.fn()}
        pendingMetadataWorkCount={0}
        works={works}
        searchQuery=""
        onSearchQueryChange={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: /清除待同步作品/ })).toBeNull();

    rerender(
      <LibraryGrid
        mode="recent"
        onClearPendingMetadataWorks={vi.fn()}
        onSelectWork={vi.fn()}
        pendingMetadataWorkCount={5}
        works={works}
        searchQuery=""
        onSearchQueryChange={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: /清除待同步作品/ })).toBeNull();
  });

  it("opens source panel popup and shows roots", () => {
    const onAddLibrary = vi.fn();
    const onRescanRoot = vi.fn();
    const onClearRootIndex = vi.fn();
    render(
      <LibraryGrid
        onAddLibrary={onAddLibrary}
        onClearRootIndex={onClearRootIndex}
        onRescanRoot={onRescanRoot}
        onSelectWork={vi.fn()}
        libraryRoots={localRoots}
        works={[]}
        searchQuery=""
        onSearchQueryChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /^来源/ }));

    expect(screen.getByTitle("/Volumes/Local")).toHaveTextContent("Local");
    expect(screen.getByTitle("所选文件夹内的每个子文件夹是一部作品")).toHaveTextContent("主目录");
    expect(screen.getByText("8")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /刷新 Local/ }));
    fireEvent.click(screen.getByRole("button", { name: /移除 Local/ }));
    fireEvent.click(screen.getByRole("button", { name: /添加来源/ }));

    expect(onAddLibrary).toHaveBeenCalled();
    expect(onRescanRoot).toHaveBeenCalledWith(localRoots[0]);
    expect(onClearRootIndex).toHaveBeenCalledWith(localRoots[0]);
  });

  it("keeps cached works visible and offers one-click reconnect for an offline NAS", () => {
    const onReconnectRoot = vi.fn();
    render(
      <LibraryGrid
        libraryRoot="/Volumes/DLsite"
        libraryRoots={dlsiteRoots}
        onReconnectRoot={onReconnectRoot}
        onSelectWork={vi.fn()}
        works={works}
        searchQuery=""
        onSearchQueryChange={vi.fn()}
      />,
    );

    expect(screen.getByText(/DLsite 当前离线，仍显示上次保存的 12 个作品/)).toBeTruthy();
    expect(screen.getByText("サンプル音声")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "连接 NAS" }));
    expect(onReconnectRoot).toHaveBeenCalledWith(dlsiteRoots[0]);

    fireEvent.click(screen.getByRole("button", { name: /^来源/ }));
    expect(screen.getByRole("button", { name: "连接 DLsite" })).toBeTruthy();
  });

  it("filters local works through a file-manager style path tree", () => {
    const localWorks: WorkSummary[] = [
      {
        ...works[0],
        id: "generic_folder:Circle A Work",
        sourceType: "generic_folder",
        externalId: "Circle A Work",
        rjCode: null,
        title: "社团A作品",
        rootPaths: ["/Volumes/Local/社团A/作品一"],
        metadataJson: null,
      },
      {
        ...works[0],
        id: "generic_folder:Circle B Work",
        sourceType: "generic_folder",
        externalId: "Circle B Work",
        rjCode: null,
        title: "社团B作品",
        rootPaths: ["/Volumes/Local/社团B/作品二"],
        metadataJson: null,
      },
    ];

    render(
      <LibraryGrid
        onSelectWork={vi.fn()}
        libraryRoots={localRoots}
        works={localWorks}
        searchQuery=""
        onSearchQueryChange={vi.fn()}
      />,
    );

    expect(screen.getByRole("tree", { name: "本地路径筛选" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "筛选目录 社团A" })).toHaveTextContent("社团A 1");
    expect(screen.queryByRole("button", { name: "筛选目录 作品一" })).toBeNull();
    expect(screen.queryByRole("button", { name: "筛选目录 作品二" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "筛选目录 社团A" }));

    expect(screen.getByText("社团A作品")).toBeTruthy();
    expect(screen.queryByText("社团B作品")).toBeNull();
    expect(screen.getByRole("button", { name: "筛选目录 社团A" })).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(screen.getByRole("button", { name: "显示全部本地路径" }));

    expect(screen.getByText("社团A作品")).toBeTruthy();
    expect(screen.getByText("社团B作品")).toBeTruthy();
  });

  it("不把来源根目录下的作品标题当成筛选项", () => {
    const directChildWorks: WorkSummary[] = ["作品一", "作品二"].map((title, index) => ({
      ...works[0],
      id: `generic_folder:${index}`,
      sourceType: "generic_folder",
      externalId: title,
      rjCode: null,
      title,
      rootPaths: [`/Volumes/Local/${title}`],
      metadataJson: null,
    }));

    render(
      <LibraryGrid
        libraryRoots={localRoots}
        onSelectWork={vi.fn()}
        searchQuery=""
        works={directChildWorks}
        onSearchQueryChange={vi.fn()}
      />,
    );

    expect(screen.queryByRole("tree", { name: "本地路径筛选" })).toBeNull();
    expect(screen.queryByRole("button", { name: "筛选目录 作品一" })).toBeNull();
    expect(screen.queryByRole("button", { name: "筛选目录 作品二" })).toBeNull();
  });

  it.each(["recent", "library"] as const)("%s 忽略旧列表偏好，只显示卡片且不显示已同步标记", (mode) => {
    localStorage.setItem("library.viewMode", "list");
    const { container } = render(
      <LibraryGrid mode={mode} onSelectWork={vi.fn()} works={works} searchQuery="" onSearchQueryChange={vi.fn()} />,
    );

    expect(container.querySelector(".work-grid")).not.toHaveClass("list-view");
    expect(container.querySelector(".work-grid .work-card")).toHaveTextContent("サンプル音声");
    expect(screen.queryByRole("group", { name: "视图方式" })).toBeNull();
    expect(screen.queryByRole("button", { name: /网格视图|列表视图/ })).toBeNull();
    expect(screen.queryByText("已同步")).toBeNull();
    expect(screen.getByRole("searchbox", { name: "搜索作品" })).toBeInTheDocument();
  });

  it("以专用工具栏和空状态呈现最近播放", () => {
    render(
      <LibraryGrid
        isScanning
        libraryRoots={localRoots}
        mode="recent"
        onAddLibrary={vi.fn()}
        onRescan={vi.fn()}
        onSelectWork={vi.fn()}
        scanMessage="不应显示的扫描状态"
        searchQuery=""
        works={[]}
        onSearchQueryChange={vi.fn()}
      />,
    );

    expect(screen.getByRole("region", { name: "最近播放" })).toBeTruthy();
    expect(screen.getByText("暂无最近播放。播放一部当前可用的作品后会出现在这里。")).toBeTruthy();
    expect(screen.getByLabelText("搜索作品")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "视图方式" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^来源/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "刷新" })).toBeNull();
    expect(screen.queryByLabelText("排序")).toBeNull();
    expect(screen.queryByRole("tree", { name: "本地路径筛选" })).toBeNull();
    expect(screen.queryByLabelText("元数据快捷筛选" )).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText("不应显示的扫描状态")).toBeNull();
    expect(screen.queryByText(/添加本地音声资料库目录后/)).toBeNull();
  });

  it("最近播放保持上层传入的时间顺序", () => {
    const recentWorks: WorkSummary[] = [
      {
        ...works[0],
        id: "recent:newest",
        title: "Z 最近播放",
        lastPlayedAt: "2026-07-17T08:00:00.000Z",
      },
      {
        ...works[0],
        id: "recent:older",
        title: "A 较早播放",
        lastPlayedAt: "2026-07-16T08:00:00.000Z",
      },
    ];

    render(
      <LibraryGrid
        mode="recent"
        onSelectWork={vi.fn()}
        searchQuery=""
        works={recentWorks}
        onSearchQueryChange={vi.fn()}
      />,
    );

    expect(Array.from(document.querySelectorAll(".work-card strong")).map((node) => node.textContent)).toEqual([
      "Z 最近播放",
      "A 较早播放",
    ]);
  });

  it("persists the sort selection when the library grid remounts", () => {
    const { unmount } = render(
      <LibraryGrid
        onSelectWork={vi.fn()}
        works={works}
        searchQuery=""
        onSearchQueryChange={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("排序"), { target: { value: "media-desc" } });
    unmount();

    render(
      <LibraryGrid
        onSelectWork={vi.fn()}
        works={works}
        searchQuery=""
        onSearchQueryChange={vi.fn()}
      />,
    );

    expect(screen.getByLabelText("排序")).toHaveValue("media-desc");
    expect(localStorage.getItem("library.viewMode")).toBeNull();
  });


  it("shows empty state when no works and library is set", () => {
    render(
      <LibraryGrid
        onSelectWork={vi.fn()}
        works={[]}
        libraryRoot="/some/path"
        searchQuery=""
        onSearchQueryChange={vi.fn()}
      />,
    );

    expect(screen.getByText(/未发现作品/)).toBeTruthy();
  });

  it("shows prompt to add library when no root", () => {
    render(
      <LibraryGrid
        onSelectWork={vi.fn()}
        works={[]}
        searchQuery=""
        onSearchQueryChange={vi.fn()}
      />,
    );

    expect(screen.getByText(/添加本地音声资料库目录后/)).toBeTruthy();
  });

  it("shows scan progress while scanning", () => {
    render(
      <LibraryGrid
        isScanning
        onSelectWork={vi.fn()}
        scanMessage="正在扫描：已检查 12 个文件。"
        works={[]}
        searchQuery=""
        onSearchQueryChange={vi.fn()}
      />,
    );

    expect(screen.getByRole("progressbar")).toBeTruthy();
    expect(screen.getByText("正在扫描：已检查 12 个文件。")).toBeTruthy();
  });
});
