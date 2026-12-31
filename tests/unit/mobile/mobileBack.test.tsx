import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ModalDialog } from "../../../src/renderer/components/ModalDialog";
import { LibraryGrid } from "../../../src/renderer/components/LibraryGrid";
import { useMobileBack } from "../../../src/renderer/mobile/useMobileBack";

afterEach(() => vi.unstubAllGlobals());

function Page({ back, dismiss, busy }: { back: () => boolean; dismiss?: () => void; busy?: boolean }) {
  useMobileBack(true, back);
  return <div className="mobile-page" data-page="detail">{dismiss && <ModalDialog titleId="heading" onClose={dismiss} busy={busy}>
    <h2 id="heading">设置</h2>
  </ModalDialog>}</div>;
}

const press = () => fireEvent(window, new Event("kuma:android-back", { cancelable: true }));

function swipe(target: Element, start: number, end: number, first = end, down = 0) {
  const point = (x: number, y: number) => ({ clientX: x, clientY: y + 100, identifier: 1 });
  fireEvent.touchStart(target, { touches: [point(start, 0)] });
  fireEvent.touchMove(target, { touches: [point(first, down)] });
  fireEvent.touchMove(target, { touches: [point(end, 2)] });
  fireEvent.touchEnd(target, { touches: [], changedTouches: [point(end, 2)] });
}

it("Android 返回优先关闭弹窗，首页交回系统", () => {
  vi.stubGlobal("dlsitePlayer", { platform: "android" });
  const back = vi.fn(() => false);
  const dismiss = vi.fn();
  const view = render(<Page back={back} dismiss={dismiss} />);
  expect(press()).toBe(false);
  expect(dismiss).toHaveBeenCalledOnce();
  expect(back).not.toHaveBeenCalled();
  view.rerender(<Page back={back} />);
  expect(press()).toBe(true);
  back.mockReturnValue(true);
  expect(press()).toBe(false);
  expect(back).toHaveBeenCalledTimes(2);
});

it.each(["library", "recent"] as const)("Android 返回只关闭 %s 的顶层菜单并还原焦点", mode => {
  vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: true, platform: "android" });
  const back = vi.fn(() => mode !== "recent");
  function Library() {
    const dismiss = useMobileBack(true, back);
    return <div className="mobile-page" data-page={mode}>
      <button onClick={() => dismiss(back)}>返回上页</button>
      <LibraryGrid mode={mode} searchQuery="" onSearchQueryChange={vi.fn()} onSelectWork={vi.fn()}
        works={[{ id: "file", title: "远行", sourceType: "local", externalId: null, rjCode: null,
          creator: null, workKind: "folder", language: "ja", coverPath: null, audioCount: 1,
          imageCount: 0, videoCount: 0, hasSubtitles: false, progress: 0,
          mediaFiles: [], subtitleFiles: [], metadataJson: null }]}
        libraryRoots={[{ id: 1, name: "本机", type: "local", path: "files", workDirectoryDepth: 0,
          status: "available", lastScannedAt: null, lastSeenAt: null, lastError: null, workCount: 1 }]}
        collections={[{ id: 1, name: "旅行", workIds: [] }]} onAddAllToCollection={vi.fn()} />
    </div>;
  }
  render(<Library />);
  for (const name of mode === "recent" ? [/管理列表 远行/] : [/来源 \(/, /批量收藏/, /管理列表 远行/]) {
    const trigger = screen.getByRole("button", { name });
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(press()).toBe(false);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    swipe(document.querySelector("[data-back-popover]")!, 10, 190);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "返回上页" }));
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(back).not.toHaveBeenCalled();
  }
  expect(press()).toBe(mode === "recent");
  expect(back).toHaveBeenCalledOnce();
});

it.each(["ios", "android"])("%s 提交中返回不播放退场，失败后不重放旧的返回请求", platform => {
  vi.stubGlobal("dlsitePlayer", { platform });
  const props = { back: vi.fn(() => true), dismiss: vi.fn() };
  const view = render(<Page {...props} busy />);
  const dialog = screen.getByRole("dialog");
  const animate = vi.fn(() => ({ cancel: vi.fn() }));
  Object.defineProperties(dialog, { offsetWidth: { value: 320 }, animate: { value: animate } });
  const start = { identifier: 1, clientX: 5, clientY: 80 };
  const end = { ...start, clientX: 220 };
  if (platform === "android") {
    expect(press()).toBe(false);
  } else {
    fireEvent.touchStart(dialog, { touches: [start] });
    fireEvent.touchMove(dialog, { touches: [end] });
    expect(dialog).not.toHaveAttribute("data-departing");
  }
  view.rerender(<Page {...props} busy={false} />);
  if (platform === "ios") fireEvent.touchEnd(dialog, { touches: [], changedTouches: [end] });
  fireEvent.resize(window);
  expect(animate).not.toHaveBeenCalled();
  expect(props.dismiss).not.toHaveBeenCalled();
  expect(props.back).not.toHaveBeenCalled();
  expect(press()).toBe(false);
  fireEvent.resize(window);
  expect(props.dismiss).toHaveBeenCalledOnce();
});

it.each(["ios", "android"])("%s 页面中间可右滑，纵向或斜向起手、轮播和底栏不会返回", platform => {
  vi.stubGlobal("dlsitePlayer", { platform });
  const back = vi.fn(() => true);
  const { container } = render(<Page back={back} />);
  const panel = container.querySelector(".mobile-page")!;
  swipe(panel, 300, 500, 305, 30);
  swipe(panel, 300, 500, 330, 24);
  swipe(panel, 300, 500, 480, 135);
  swipe(panel, 300, 100);
  swipe(container, 300, 500);
  for (const name of ["mobile-reel", "mobile-mini", "mobile-tabs", "mobile-scrub"]) {
    const child = panel.appendChild(document.createElement("div"));
    child.className = name;
    swipe(child, 300, 500);
  }
  expect(back).not.toHaveBeenCalled();
  swipe(panel, 300, 500);
  expect(back).toHaveBeenCalledOnce();
  swipe(panel, 4, 155);
  expect(back).toHaveBeenCalledTimes(2);
  swipe(panel, window.innerWidth - 4, window.innerWidth - 155);
  expect(back).toHaveBeenCalledTimes(platform === "ios" ? 3 : 2);
});

it("横向列表优先滚动，到达起点后需要再右滑一次才返回", () => {
  vi.stubGlobal("dlsitePlayer", { platform: "ios" });
  const back = vi.fn(() => true);
  const { container } = render(<Page back={back} />);
  const strip = container.querySelector(".mobile-page")!.appendChild(document.createElement("div"));
  strip.style.overflowX = "auto";
  Object.defineProperties(strip, { clientWidth: { value: 200 }, scrollWidth: { value: 400 } });
  strip.scrollLeft = 200;
  const point = (clientX: number) => ({ identifier: 1, clientX, clientY: 100 });
  fireEvent.touchStart(strip, { touches: [point(120)] });
  strip.scrollLeft = 0;
  fireEvent.touchMove(strip, { touches: [point(158)] });
  fireEvent.touchMove(strip, { touches: [point(320)] });
  fireEvent.touchEnd(strip, { touches: [], changedTouches: [point(320)] });
  expect(back).not.toHaveBeenCalled();
  swipe(strip, 120, 320);
  expect(back).toHaveBeenCalledOnce();
});

it.each(["ios", "android", "win32", "darwin"])("%s 右滑收起视频，停靠的视频不能截走下层的手势", platform => {
  const mobile = platform === "ios" || platform === "android";
  vi.stubGlobal("dlsitePlayer", { isTauri: true, platform, isMobile: mobile });
  const back = vi.fn(() => true);
  function Video() {
    useMobileBack(mobile, back);
    return <main className="workspace">
      <section className="detail-stack" inert>详情</section>
      <section className={"now-playing-view video-immersive" + (mobile ? " mobile-video" : "")}>
        <video /><input type="range" />
      </section>
    </main>;
  }
  const { container } = render(<Video />);
  const stage = container.querySelector("video")!;
  const detail = container.querySelector<HTMLElement>(".detail-stack")!;
  swipe(container.querySelector("input")!, 120, 320);
  swipe(detail, 120, 320);
  expect(back).not.toHaveBeenCalled();
  swipe(stage, 120, 320);
  expect(back).toHaveBeenCalledOnce();
  stage.parentElement!.className = "player-video-dock";
  detail.removeAttribute("inert");
  swipe(stage, 120, 320);
  expect(back).toHaveBeenCalledOnce();
  swipe(detail, 120, 320);
  expect(back).toHaveBeenCalledTimes(2);
});
