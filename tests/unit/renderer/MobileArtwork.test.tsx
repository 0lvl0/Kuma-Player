import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ArtworkPreview } from "../../../src/renderer/components/ArtworkPreview";
import { CardArtwork } from "../../../src/renderer/components/CardArtwork";
import { ScrollFeedEnd } from "../../../src/renderer/hooks/useScrollFeed";
import { MobileHalo } from "../../../src/renderer/mobile/MobileHalo";

let intersect: IntersectionObserverCallback;
const change = async (targets: Element[], isIntersecting: boolean) => act(async () => {
  intersect(targets.map(target => ({ target, isIntersecting } as IntersectionObserverEntry)), {} as IntersectionObserver);
});
const images = () => Array.from(document.querySelectorAll<HTMLImageElement>(".card-artwork img"));
const pending = () => images().filter(image => image.dataset.artwork === "loading").map(image => image.alt);
function grid(count = 10) {
  const view = render(<StrictMode><div className="mobile-page">
    <div className="fs-library-results">
      {Array.from({ length: count }, (_, i) => <CardArtwork key={i} url={"/cover/" + i} alt={String(i)} />)}
    </div>
  </div></StrictMode>);
  const cards = Array.from(view.container.querySelectorAll(".card-artwork"));
  return { ...view, cards, page: view.container.firstElementChild! };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("dlsitePlayer", { isMobile: true });
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { intersect = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("只让四张列表图同时下载解码，先处理视口内的卡片，离屏中断不等待 300ms", async () => {
  const { cards, unmount } = grid();
  vi.spyOn(cards[0].parentElement!, "getBoundingClientRect").mockReturnValue({ top: 100, bottom: 500 } as DOMRect);
  cards.forEach((el, i) => vi.spyOn(el, "getBoundingClientRect").mockReturnValue(
    { top: (i - 2) * 100, bottom: (i - 1) * 100 } as DOMRect));
  await change(cards, false);
  expect(vi.getTimerCount()).toBe(0);
  await change(cards, true);
  expect(pending()).toEqual(["3", "4", "5", "6"]);
  const [waiting, good] = images();
  let finish!: () => void;
  waiting.decode = () => new Promise(resolve => { finish = resolve; });
  fireEvent.load(waiting);
  expect(pending()).toHaveLength(4);
  await act(async () => { fireEvent.load(good); });
  expect(good).toHaveAttribute("data-artwork", "ready");
  expect(pending()).toHaveLength(4);
  await change(cards.slice(0, 4), false);
  expect(waiting).not.toHaveAttribute("src");
  await act(async () => finish());
  expect(pending()).toEqual(["5", "6", "7", "8"]);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it("在其他页面下只保留已解码图片，前台恢复后补载，隐藏期间不消耗重试", async () => {
  const { cards, page } = grid(6);
  await change(cards, true);
  const [good, discarded] = images();
  await act(async () => { fireEvent.load(good); });
  await act(async () => { page.setAttribute("inert", ""); });
  expect(images()).toEqual([good]);
  expect(discarded).not.toHaveAttribute("src");
  fireEvent(window, new Event("online"));
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(images()).toEqual([good]);
  await act(async () => { page.removeAttribute("inert"); });
  expect(pending()).toHaveLength(4);
  expect(images()[0]).toBe(good);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  expect(images()).toEqual([good]);
  hidden.mockReturnValue(false);
  await act(async () => { fireEvent(document, new Event("visibilitychange")); });
  expect(pending()).toHaveLength(4);
});

it("排序使首屏卡片移出视野后，首次不可见通知也能释放图片", async () => {
  const card = (eager: boolean) => <div className="fs-library-results">
    <CardArtwork url="/same" alt="排序测试" eager={eager} />
  </div>;
  const { container, rerender } = render(card(true));
  await act(async () => {});
  const [loading] = images();
  expect(loading).toHaveAttribute("src", "/same");
  rerender(card(false));
  await change([container.querySelector(".card-artwork")!], false);
  expect(images()).toHaveLength(0);
  expect(loading).not.toHaveAttribute("src");
});

it("收到内存警告立即释放离屏和被覆盖的缩略图，返回时按并发上限重新载入", async () => {
  const pressure = () => fireEvent(window, new CustomEvent("kuma:audio-session", { detail: "memory-warning" }));
  const { cards, page, unmount } = grid(6);
  await change(cards, true);
  const [visible, outside] = images();
  await act(async () => { fireEvent.load(visible); fireEvent.load(outside); });
  await change([cards[1]], false);
  expect(images()).toContain(outside);
  pressure();
  expect(outside).not.toHaveAttribute("src");
  expect(images()).toContain(visible);
  await act(async () => { page.setAttribute("inert", ""); });
  expect(images()).toEqual([visible]);
  pressure();
  expect(images()).toHaveLength(0);
  expect(visible).not.toHaveAttribute("src");
  await act(async () => { page.removeAttribute("inert"); });
  expect(pending()).toEqual(["0", "2", "3", "4"]);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it("同一轮事件内页面被覆盖和内存告警相遇时，延迟到达的可见性通知不会重新挂图", async () => {
  const { cards, page } = grid(1);
  await change(cards, true);
  const [good] = images();
  await act(async () => { fireEvent.load(good); });
  await act(async () => {
    page.setAttribute("inert", "");
    window.dispatchEvent(new CustomEvent("kuma:audio-session", { detail: "memory-warning" }));
  });
  expect(images()).toHaveLength(0);
  expect(good).not.toHaveAttribute("src");
  await act(async () => { page.removeAttribute("inert"); });
  expect(pending()).toEqual(["0"]);
});

it("无响应的图片释放位置，不堵塞后续请求，超时重试次数有限", async () => {
  const { cards } = grid(5);
  await change(cards, true);
  expect(pending()).toEqual(["0", "1", "2", "3"]);
  await act(() => vi.advanceTimersByTimeAsync(22000));
  expect(pending()).toEqual(["4"]);
  for (let i = 0; i < 12; i++) await act(() => vi.advanceTimersByTimeAsync(22000));
  expect(images()).toHaveLength(0);
  expect(document.querySelectorAll("[data-failed]")).toHaveLength(5);
  expect(vi.getTimerCount()).toBe(0);
});

it("被其他页面覆盖时路过列表末尾不会触发追加，返回时只追加一次", async () => {
  const loadMore = vi.fn();
  const { container } = render(<div className="mobile-page" inert>
    <div className="fs-library-results">
      <ScrollFeedEnd feed={{ hasMore: true, loading: false, error: null, loadMore, resetKey: "test" }} />
    </div>
  </div>);
  const list = container.querySelector(".fs-library-results")!;
  Object.defineProperties(list, { clientHeight: { value: 300 }, scrollHeight: { value: 330 } });
  await change([list.firstElementChild!], true);
  fireEvent.scroll(list);
  expect(loadMore).not.toHaveBeenCalled();
  await act(async () => { list.parentElement!.removeAttribute("inert"); });
  fireEvent.scroll(list);
  expect(loadMore).toHaveBeenCalledOnce();
});

it("外层歌单被详情页覆盖时内层列表暂停预载，所有层恢复可见后再追加", async () => {
  const loadMore = vi.fn();
  const { container } = render(<div className="mobile-page" inert>
    <div className="mobile-page" inert>
      <div className="fs-library-results">
        <ScrollFeedEnd feed={{ hasMore: true, loading: false, error: null, loadMore, resetKey: "playlist" }} />
      </div>
    </div>
  </div>);
  const list = container.querySelector(".fs-library-results")!;
  Object.defineProperties(list, { clientHeight: { value: 500 }, scrollHeight: { value: 900 } });
  await act(async () => { list.parentElement!.removeAttribute("inert"); });
  fireEvent.scroll(list);
  expect(loadMore).not.toHaveBeenCalled();
  await act(async () => { container.firstElementChild!.removeAttribute("inert"); });
  expect(loadMore).toHaveBeenCalledOnce();
});

it("预览只复用同一网关同一张图的像素，切换作品立即清空，原图淡入后释放", () => {
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  const base = "http://127.0.0.1:4412/kuma/" + "e".repeat(32) + "/image" + "a".repeat(96) + "/";
  const source = document.createElement("img");
  source.dataset.artwork = "ready";
  source.src = base + "preview.jpg";
  Object.defineProperties(source, { naturalWidth: { value: 1440 }, naturalHeight: { value: 960 } });
  const host = document.createElement("div");
  host.className = "card-artwork";
  host.appendChild(source);
  document.body.appendChild(host);
  try {
    const original = base + "file.bin";
    const { container, rerender } = render(<ArtworkPreview url={original} />);
    const canvas = container.querySelector("canvas")!;
    expect(canvas.hidden).toBe(false);
    expect(drawImage).toHaveBeenCalledWith(source, 0, 0, 192, 128);
    expect(container.querySelector("img")).toBeNull();
    rerender(<ArtworkPreview url={original.replace("4412", "4413")} />);
    expect(canvas.width).toBe(0);
    expect(canvas.hidden).toBe(true);
    expect(drawImage).toHaveBeenCalledOnce();
    rerender(<ArtworkPreview url={original} />);
    rerender(<ArtworkPreview url={original} ready />);
    expect(canvas.width).toBe(192);
    act(() => vi.advanceTimersByTime(230));
    expect(canvas.width).toBe(0);
    expect(canvas.hidden).toBe(true);
  } finally { host.remove(); }
});

it("原图延迟时从当前图的小预览取色，忽略相邻图和已经卸载的播放器", async () => {
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  const player = <div>
    <MobileHalo src="/current" />
    <div className="mobile-slide" data-current="false">
      <canvas className="artwork-preview" /><img src="/next" alt="" />
    </div>
    <div className="mobile-slide" data-current="true">
      <canvas className="artwork-preview" width={144} height={96} /><img src="/current" alt="" />
    </div>
  </div>;
  render(player).unmount();
  const { container } = render(player);
  await act(async () => {});
  const current = container.querySelector('[data-current="true"] .artwork-preview');
  expect(drawImage).toHaveBeenCalledExactlyOnceWith(current, 0, 0, 144, 96);
  const original = container.querySelector('[data-current="true"] img')!;
  Object.defineProperties(original, { naturalWidth: {value: 1600}, naturalHeight: {value: 1200} });
  fireEvent.load(original);
  expect(drawImage).toHaveBeenLastCalledWith(original, 0, 0, 192, 144);
  const active = container.querySelectorAll<HTMLCanvasElement>(".mobile-halo canvas[data-active]");
  expect(active).toHaveLength(1);
  expect([active[0].width, active[0].height]).toEqual([192, 144]);
  expect(container.querySelector(".mobile-halo img")).toBeNull();
});

it("切图时只让当前地址的原图更新虚化背景，保留竖图比例", () => {
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  const view = (src: string) => <div><MobileHalo src={src} />
    <div className="mobile-slide" data-current="true"><img src="/earlier" /><img src="/current" /></div>
  </div>;
  const { container, rerender } = render(view("/earlier"));
  const [old, current] = container.querySelectorAll("img");
  for (const image of [old, current]) {
    Object.defineProperties(image, { naturalWidth: { value: 900 }, naturalHeight: { value: 1800 } });
  }
  rerender(view("/current"));
  fireEvent.load(old);
  expect(drawImage).not.toHaveBeenCalled();
  fireEvent.load(current);
  expect(drawImage).toHaveBeenCalledExactlyOnceWith(current, 0, 0, 96, 192);
});
