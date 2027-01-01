import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppShell } from "../../../src/renderer/components/AppShell";
import { LibraryGrid } from "../../../src/renderer/components/LibraryGrid";
import { VoiceComicLibraryView } from "../../../src/renderer/components/VoiceComicLibraryView";
import { WorkDetail } from "../../../src/renderer/components/WorkDetail";
import { DetailToolbar } from "../../../src/renderer/components/DetailToolbar";
import { MobilePages } from "../../../src/renderer/mobile/MobilePages";
import { useCompactMobileLayout } from "../../../src/renderer/hooks/useCompactMobileLayout";
import type { WorkSummary } from "../../../src/renderer/components/types";

beforeEach(() => {
  vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: true, platform: "ios" });
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});
afterEach(() => { vi.unstubAllGlobals(); });

it("切歌重绘复用同一个尺寸查询，旋转仍更新布局且卸载后移除监听", () => {
  const viewport = Object.assign(new EventTarget(), { matches: true });
  const remove = vi.spyOn(viewport, "removeEventListener");
  const query = vi.fn(() => viewport);
  vi.stubGlobal("matchMedia", query);
  const view = renderHook(useCompactMobileLayout);
  expect(view.result.current).toBe(true);
  for (let i = 0; i < 40; i++) view.rerender();
  viewport.matches = false;
  act(() => { viewport.dispatchEvent(new Event("change")); });
  expect(view.result.current).toBe(false);
  expect(query).toHaveBeenCalledOnce();
  view.unmount();
  expect(remove).toHaveBeenCalledOnce();
});

it("iOS 详情复用滚动区域，播放器覆盖时保留位置，关闭详情后释放内容", () => {
  const pages = (title: string | null, playerOpen = false) => <MobilePages view="asmr"
    asmr={<span>目录</span>} catalog={null} detail={title && <h1>{title}</h1>}
    playerOpen={playerOpen} preview={false} />;
  const view = render(pages(null));
  const viewport = view.container.querySelector<HTMLElement>("[data-detail-viewport]")!;
  expect(viewport).toHaveAttribute("inert");
  expect(viewport).not.toHaveClass("mobile-page");
  view.rerender(pages("第一部"));
  expect(view.container.querySelector(".detail-stack")).toBe(viewport);
  expect(viewport.closest(".mobile-page")).toHaveAttribute("data-page", "detail");
  expect(viewport).not.toHaveAttribute("inert");
  viewport.scrollTop = 216;
  view.rerender(pages("更新", true));
  expect(viewport).toHaveAttribute("inert");
  expect(viewport).toHaveTextContent("第一部");
  view.rerender(pages("更新"));
  expect(viewport.scrollTop).toBe(216);
  expect(viewport).toHaveTextContent("更新");
  view.rerender(pages(null, true));
  expect(viewport).toBeEmptyDOMElement();
  expect(viewport.closest("[data-page]")).toBeNull();
  view.rerender(pages("第二部"));
  expect(view.container.querySelector(".detail-stack")).toBe(viewport);
  expect(viewport).toHaveTextContent("第二部");
});

it("iOS 顶栏独立于滚动内容，每层详情只展示自己的按钮并保留原滚动位置", () => {
  const back = vi.fn();
  const layer = (name: string, stacked = false, playerOpen = false) => <MobilePages
    view="recent" asmr={null} catalog={null} stacked={stacked} playerOpen={playerOpen} preview={false}
    detail={<section className="work-detail">
      <DetailToolbar><button data-page-back onClick={() => back(name)}>{name}</button></DetailToolbar>
      <p>{name}的正文</p>
    </section>} />;
  const view = render(layer("甲"));
  const viewport = view.container.querySelector<HTMLElement>("[data-detail-viewport]")!;
  const button = screen.getByRole("button", { name: "甲" });
  expect(button.closest(".detail-stack, .work-detail")).toBeNull();
  expect(button.closest(".mobile-page")).toBe(viewport.closest(".mobile-page"));
  viewport.scrollTop = 320;
  view.rerender(layer("甲", false, true));
  expect(button.closest("[inert]")).not.toBeNull();
  view.rerender(layer("乙", true));
  expect(button.closest("[inert]")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "乙" }));
  expect(back).toHaveBeenCalledWith("乙");
  view.rerender(layer("甲"));
  expect(view.container.querySelectorAll(".work-detail-toolbar")).toHaveLength(1);
  expect(viewport.scrollTop).toBe(320);
  fireEvent.click(screen.getByRole("button", { name: "甲" }));
  expect(back).toHaveBeenLastCalledWith("甲");
});

it("Android 仍在现有详情页内部滚动，返回目录时移除详情", () => {
  vi.stubGlobal("dlsitePlayer", { isMobile: true, platform: "android" });
  const props = { view: "library", catalog: <span>本机</span>, asmr: null, playerOpen: false, preview: false };
  const view = render(<MobilePages {...props} detail={<h1>作品</h1>} />);
  expect(view.container.querySelector(".mobile-page > .detail-stack")).toHaveTextContent("作品");
  expect(view.container.querySelector("[data-detail-viewport]")).toBeNull();
  view.rerender(<MobilePages {...props} detail={null} />);
  expect(view.container.querySelector(".detail-stack")).toBeNull();
});

it("手机底栏默认保留最近播放、两个在线来源和设置，点击设置直接进入", () => {
  const navigate = vi.fn();
  render(<AppShell activeView="recent" player={null} onNavigate={navigate}>{null}</AppShell>);
  const tabs = within(screen.getByRole("navigation", { name: "资料库导航" }));
  expect(tabs.getAllByRole("button").map(button => button.textContent))
    .toEqual(["最近播放", "ASMR.ONE", "Kikoeru", "设置"]);
  fireEvent.click(tabs.getByRole("button", { name: "设置" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(navigate).toHaveBeenCalledWith("settings");
});

it("本机和漫画可同时显示，隐藏 Kikoeru 不影响其他入口和播放列表高亮", () => {
  const navigate = vi.fn();
  render(<AppShell activeView="asmr-playlists" player={null} showKikoeru={false}
    showLocalLibrary showVoiceComics onNavigate={navigate}>{null}</AppShell>);
  const tabs = within(screen.getByRole("navigation", { name: "资料库导航" }));
  expect(tabs.getAllByRole("button").map(button => button.textContent))
    .toEqual(["最近播放", "ASMR.ONE", "漫画", "本机", "设置"]);
  expect(tabs.getByRole("button", { name: "ASMR.ONE" })).toHaveAttribute("aria-current", "page");
  fireEvent.click(tabs.getByRole("button", { name: "本机" }));
  fireEvent.click(tabs.getByRole("button", { name: "漫画" }));
  expect(navigate.mock.calls).toEqual([["library"], ["voice-comic"]]);
});

it.each(["favorites", "collection:42"])("手机打开 %s 时仍高亮最近播放", activeView => {
  render(<AppShell activeView={activeView} player={null} onNavigate={vi.fn()}>{null}</AppShell>);
  expect(screen.getByRole("button", { current: "page" })).toHaveAccessibleName("最近播放");
});

it("读取本机索引时不闪现导入按钮，读取完毕后直接导入文件", () => {
  const props = { works: [], searchQuery: "", onSearchQueryChange: vi.fn(), onSelectWork: vi.fn(), onAddLibrary: vi.fn() };
  const view = render(<LibraryGrid {...props} loading />);
  expect(screen.getByRole("status")).toHaveTextContent("正在读取作品");
  expect(screen.queryByRole("button", { name: "导入文件" })).toBeNull();
  view.rerender(<LibraryGrid {...props} loading={false} />);
  fireEvent.click(screen.getByRole("button", { name: "导入文件" }));
  expect(props.onAddLibrary).toHaveBeenCalledOnce();
});

it("漫画收起筛选时保留搜索，弹窗先显示作品标签，关闭后保留列表滚动位置", () => {
  render(<VoiceComicLibraryView works={[{
    id: "comic", title: "星空车站", code: null, circle: null, coverUrl: null,
    durationMs: null, addedAt: "", tags: ["旅途"],
    versions: [{ id: "first", edition: "translated", title: "第一话", format: "MP4", durationMs: null }],
  }]} />);
  expect(screen.getByRole("searchbox")).toBeVisible();
  expect(screen.queryByRole("combobox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "筛选和排序" }));
  expect(screen.getByRole("combobox", { name: "作品排序" })).toBeVisible();
  const card = screen.getByRole("button", { name: "查看作品 星空车站" });
  const list = card.closest(".voice-comic-library")!;
  list.scrollTop = 246;
  card.focus();
  const restoreFocus = vi.spyOn(card, "focus");
  fireEvent.click(card);
  const dialog = within(screen.getByRole("dialog"));
  const radio = dialog.getByRole("radio");
  const tag = dialog.getByRole("button", { name: "按标签筛选 旅途" });
  expect(tag).toAppearBefore(radio);
  fireEvent.click(dialog.getByRole("button", { name: "关闭作品详情" }));
  expect(restoreFocus).toHaveBeenCalledWith({ preventScroll: true });
  expect(list.scrollTop).toBe(246);
});

it("首次读取文件目录时预留播放按钮及音轨位置，失败后才显示错误", () => {
  const work: WorkSummary = {
    id: "kikoeru:root-1:1", sourceType: "kikoeru", externalId: "1", rjCode: null, workKind: "folder",
    language: "ja", creator: null, title: "远行", coverPath: null, rootPaths: [], audioCount: 0, imageCount: 0,
    videoCount: 0, hasSubtitles: false, progress: 0, mediaFiles: [], subtitleFiles: [], metadataJson: null,
  };
  const props = { work, onBack: vi.fn(), onSelectMedia: vi.fn(), onSelectSubtitle: vi.fn() };
  const view = render(<WorkDetail {...props} isRefreshingFiles />);
  expect(screen.getByRole("button", { name: "读取中" })).toBeDisabled();
  expect(screen.getByText("正在读取文件…")).toBeVisible();
  expect(screen.queryByText("未发现媒体文件。")).toBeNull();
  view.rerender(<WorkDetail {...props} fileRefreshError="网络中断" />);
  expect(screen.getByRole("alert")).toHaveTextContent("网络中断");
  expect(screen.queryByText("正在读取文件…")).toBeNull();
});
