import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ScrollFeedEnd } from "../../../src/renderer/hooks/useScrollFeed";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function catalog(className: string, height = 600, extent = 4200) {
  const loadMore = vi.fn();
  const feed = { hasMore: true, loading: false, error: null, loadMore, resetKey: "demo" };
  const { container } = render(<div className={className}><ScrollFeedEnd feed={feed} /></div>);
  const list = container.firstElementChild as HTMLElement;
  Object.defineProperties(list, {
    clientHeight: { get: () => height },
    scrollHeight: { value: extent },
  });
  function scroll(top: number, timeStamp: number) {
    list.scrollTop = top;
    const event = new Event("scroll");
    Object.defineProperty(event, "timeStamp", { value: timeStamp });
    fireEvent(list, event);
  }
  function resize(next: number, notify = () => { fireEvent.resize(window); }) {
    height = next;
    notify();
  }
  return { list, loadMore, scroll, resize };
}

it.each(["fs-library-results", "voice-comic-library", "local-library-body"])("%s 正常下滑时提前两屏追加，只触发一次且不改滚动位置", className => {
  const { list, loadMore, scroll, resize } = catalog(className);
  scroll(2350, 100);
  expect(loadMore).not.toHaveBeenCalled();
  scroll(2400, 200);
  scroll(2420, 220);
  resize(700);
  expect(loadMore).toHaveBeenCalledOnce();
  expect(list.scrollTop).toBe(2420);
});

it("连续快速下滑扩大预载距离，最多提前四屏", () => {
  const { scroll, loadMore } = catalog("fs-library-results");
  scroll(900, 10);
  scroll(1100, 30);
  expect(loadMore).not.toHaveBeenCalled();
  scroll(1300, 50);
  expect(loadMore).toHaveBeenCalledOnce();
});

it("停顿或向上回翻不会沿用上次下滑的速度", () => {
  const { scroll, loadMore } = catalog("fs-library-results");
  scroll(100, 10);
  scroll(300, 30);
  scroll(2200, 550);
  scroll(1900, 575);
  expect(loadMore).not.toHaveBeenCalled();
});

it("停在顶部只补足一屏余量，按列表实际高度跟随窗口变化", () => {
  const { resize, loadMore } = catalog("voice-comic-library", 600, 1500);
  resize(600);
  expect(loadMore).not.toHaveBeenCalled();
  resize(800);
  expect(loadMore).toHaveBeenCalledOnce();
});

it.each(["fs-library-results", "voice-comic-library", "local-library-body"])("%s 在平板首批仅余三屏多时直接预载，不等第一次滑动", className => {
  vi.stubGlobal("dlsitePlayer", { isMobile: true });
  let resized!: () => void;
  const observe = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resized = callback; }
    observe = observe;
    disconnect() {}
  });
  const { list, loadMore, resize, scroll } = catalog(className, 900, 4958);
  expect(observe).toHaveBeenCalledWith(list);
  resize(900, resized);
  expect(loadMore).not.toHaveBeenCalled();
  resize(1133, resized);
  expect(loadMore).toHaveBeenCalledOnce();
  scroll(180, 50);
  expect(loadMore).toHaveBeenCalledOnce();
});

it("移动端慢滑保留四屏，快速滑动时按速度扩大到最多八屏", () => {
  vi.stubGlobal("dlsitePlayer", { isMobile: true });
  const slow = catalog("fs-library-results", 600, 6600);
  slow.scroll(3590, 100);
  expect(slow.loadMore).not.toHaveBeenCalled();
  slow.scroll(3600, 150);
  expect(slow.loadMore).toHaveBeenCalledOnce();
  const fast = catalog("fs-library-results", 600, 6600);
  fast.scroll(800, 100);
  fast.scroll(1000, 120);
  expect(fast.loadMore).not.toHaveBeenCalled();
  fast.scroll(1200, 140);
  expect(fast.loadMore).toHaveBeenCalledOnce();
});

it.each([true, false])("首屏先准备数据，持续滚动跨批补充且不等待下次手势，移动端 %s", mobile => {
  vi.stubGlobal("dlsitePlayer", { isMobile: mobile });
  let frame!: FrameRequestCallback;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frame = callback; return 1; });
  const feed = { hasMore: true, loading: false, error: null, loadMore: vi.fn(), prepare: vi.fn(), resetKey: "catalog" };
  const view = (loaded: number, loading: boolean) => <div className="fs-library-results">
    <ScrollFeedEnd feed={{...feed, loading}} loaded={loaded} />
  </div>;
  const { container, rerender } = render(view(40, false));
  const list = container.firstElementChild as HTMLElement;
  let extent = 4958;
  Object.defineProperties(list, { clientHeight: { value: 1133 }, scrollHeight: { get: () => extent } });
  frame(0);
  expect(feed.prepare).toHaveBeenCalledWith(1);
  expect(feed.loadMore).not.toHaveBeenCalled();
  list.scrollTop = 8;
  fireEvent.scroll(list);
  expect(feed.prepare).toHaveBeenLastCalledWith(2);
  list.scrollTop = 2600;
  fireEvent.scroll(list);
  expect(feed.loadMore).toHaveBeenCalledOnce();
  rerender(view(40, true));
  for (const [top, time] of [[2900, 200], [3300, 225]]) {
    list.scrollTop = top;
    const event = new Event("scroll");
    Object.defineProperty(event, "timeStamp", {value: time});
    fireEvent(list, event);
  }
  expect(feed.loadMore).toHaveBeenCalledOnce();
  // Farther than the normal lead, but within the current fling's lead.
  extent = 3300 + 1133 * (mobile ? 7 : 4);
  rerender(view(80, false));
  frame(240);
  expect(feed.prepare.mock.calls).toEqual([[1], [2], [2]]);
  expect(feed.loadMore).toHaveBeenCalledTimes(2);
  expect(list.scrollTop).toBe(3300);
});

it("第二批回包后不再滑动，也会按最后可见行继续补第三批，备足后停止", () => {
  vi.stubGlobal("dlsitePlayer", {isMobile: true});
  let frame!: FrameRequestCallback;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frame = callback; return 1; });
  const feed = { hasMore:true, loading:false, error:null, resetKey:"catalog", batchSize:40, prepare:vi.fn(), loadMore:vi.fn() };
  const view = (n: number, loading=false) => <div className="fs-library-results">
    <div className="catalog-extent" data-columns="3" data-row-pitch="350" />
    <ScrollFeedEnd feed={{...feed, loading}} loaded={n}/>
  </div>;
  const {container, rerender} = render(view(40));
  const list = container.firstElementChild as HTMLElement;
  let n = 40;
  Object.defineProperties(list, {clientHeight:{value:1120}, scrollHeight:{get:()=>Math.ceil(n/3)*350}});
  frame(0);
  expect(feed.loadMore).toHaveBeenCalledOnce();
  rerender(view(40,true));
  list.scrollTop = 100;
  fireEvent.scroll(list);
  frame(16);
  expect(feed.loadMore).toHaveBeenCalledOnce();
  n = 80;
  rerender(view(n));
  frame(32);
  expect(feed.loadMore).toHaveBeenCalledTimes(2);
  n = 120;
  rerender(view(n));
  frame(48);
  expect(feed.loadMore).toHaveBeenCalledTimes(2);
  list.scrollTop = 350 * 11;
  fireEvent.scroll(list);
  expect(feed.loadMore).toHaveBeenCalledTimes(3);
  expect(feed.prepare.mock.calls).toEqual([[2],[2],[2]]);
});

it("ASMR.one 追加被歌单打断后，返回同一位置会重新请求未完成的一批", async () => {
  vi.stubGlobal("dlsitePlayer", {isMobile:true});
  const feed = { hasMore:true, loading:false, error:null, resetKey:"source", batchSize:40, prepare:vi.fn(), loadMore:vi.fn() };
  const {container} = render(<div className="mobile-page">
    <div className="fs-library-results"><ScrollFeedEnd feed={feed} loaded={40}/></div>
  </div>);
  const page=container.firstElementChild!;
  const list=page.firstElementChild!;
  Object.defineProperties(list,{clientHeight:{value:1000},scrollHeight:{value:4200}});
  list.scrollTop=720;
  fireEvent.scroll(list);
  await act(async () => { page.setAttribute("inert",""); });
  fireEvent.scroll(list);
  expect(feed.loadMore).toHaveBeenCalledOnce();
  await act(async () => { page.removeAttribute("inert"); });
  expect(feed.prepare).toHaveBeenCalledTimes(2);
  expect(feed.loadMore).toHaveBeenCalledTimes(2);
  expect(list.scrollTop).toBe(720);
});
